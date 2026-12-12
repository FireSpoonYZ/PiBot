import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Cpu,
  Loader2,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Star,
  X,
} from 'lucide-react';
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
  type Ref,
} from 'react';
import { createPortal } from 'react-dom';
import type { ModelCatalogEntry } from '../../../host-core/index.js';
import type { DesktopIdentity, DesktopPanelApi } from '../connection/types.ts';
import { formatBotModelSummary, type BotModelDisplayInput } from '../bot-settings/modelDisplay';
import { useBotModelConfig, type BotModelConfigState } from '../bot-settings/useBotModelConfig';
import {
  getViewportSafeBounds,
  useTopLayerClose,
  useViewportInsetEffect,
} from '../components/ui/Overlay';
import { errorText, useText } from '../ui';
import { useCoarsePointer } from '../useCoarsePointer';
import './composer-enhancements.css';

const INHERIT_VALUE = '__inherit';
const STANDARD_THINKING_LEVELS = ['off', 'low', 'medium', 'high', 'max'] as const;
const VIEWPORT_MARGIN = 10;
const POPOVER_GAP = 8;

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

type ModelWithOptionalMeta = ModelCatalogEntry & {
  providerName?: string;
  available?: boolean;
};

export interface QuickModelEffortPopoverProps {
  /** Reuse an already-mounted `useBotModelConfig` state from the parent if available. */
  state?: BotModelConfigState;
  /** Or provide broker credentials so this component manages `useBotModelConfig` directly. */
  api?: DesktopPanelApi;
  identity?: DesktopIdentity | null;
  deviceId?: string;
  botId?: string;
  /** Optional bot directory summary for instant display while config loads or when offline. */
  fallbackBot?: BotModelDisplayInput;
  /** Whether the client is currently connected to Center (used with `fallbackBot`). */
  connectedToCenter?: boolean;
  /** Disables opening and mutations (e.g. archived bot). */
  disabled?: boolean;
  /** Opens the full Bot Model Settings page/sheet from the popover footer link. */
  onOpenFullSettings?: () => void;
  /** Fires after a user-initiated model switch commits cleanly. */
  onModelSwitched?: (prevName: string, nextName: string) => void;
  /** Optional controlled open state (e.g. opened by `/model` slash shortcut). */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  align?: 'start' | 'end';
  side?: 'top' | 'bottom';
  className?: string;
  ref?: Ref<HTMLButtonElement>;
}

function assignRef<T>(ref: Ref<T> | undefined, value: T | null): void {
  if (!ref) return;
  if (typeof ref === 'function') ref(value);
  else ref.current = value;
}

function providerOf(model: ModelWithOptionalMeta): string {
  if (model.providerName && model.providerName.trim()) return model.providerName.trim();
  const slash = model.modelRef.indexOf('/');
  return slash > 0 ? model.modelRef.slice(0, slash) : 'default';
}

function shortModelNameFromRef(ref: string): string {
  const trimmed = ref.trim();
  const slash = trimmed.indexOf('/');
  return slash >= 0 && slash < trimmed.length - 1 ? trimmed.slice(slash + 1) : trimmed;
}

function formatContextWindow(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '';
  return n >= 1024 ? `${Math.round(n / 1024)}k` : String(n);
}

function thinkingLevelLabel(level: string, t: (zh: string, en: string) => string): string {
  switch (level) {
    case 'off': return t('关闭', 'Off');
    case 'minimal': return t('极低', 'Minimal');
    case 'low': return t('低', 'Low');
    case 'medium': return t('中', 'Medium');
    case 'high': return t('高', 'High');
    case 'xhigh': return t('很高', 'X-High');
    case 'max': return t('最高', 'Max');
    default: return level;
  }
}

/**
 * Lightweight fuzzy scorer: rewards prefix & contiguous substring matches first,
 * then ordered subsequence matches (e.g. `cs46` -> `Claude Sonnet 4.6`).
 */
function fuzzyScoreString(query: string, candidate: string): number {
  if (!query) return 1;
  const q = query.toLowerCase();
  const c = candidate.toLowerCase();
  if (c === q) return 200;
  if (c.startsWith(q)) return 160;
  const idx = c.indexOf(q);
  if (idx >= 0) {
    const prev = idx > 0 ? c[idx - 1] : ' ';
    const atBoundary = prev === ' ' || prev === '-' || prev === '_' || prev === '/' || prev === '.';
    return atBoundary ? 130 : 100;
  }
  let qi = 0;
  let score = 0;
  let consecutive = 0;
  for (let ci = 0; ci < c.length && qi < q.length; ci += 1) {
    if (c[ci] === q[qi]) {
      qi += 1;
      consecutive += 1;
      score += 4 + consecutive * 3;
    } else {
      consecutive = 0;
    }
  }
  return qi === q.length ? Math.max(1, score) : 0;
}

function scoreModelMatch(query: string, model: ModelWithOptionalMeta): number {
  const trimmed = query.trim();
  if (!trimmed) return 1;
  const provider = providerOf(model);
  return Math.max(
    fuzzyScoreString(trimmed, model.name) * 1.2,
    fuzzyScoreString(trimmed, model.modelRef),
    fuzzyScoreString(trimmed, `${provider} ${model.name}`),
    fuzzyScoreString(trimmed, provider) * 0.85,
  );
}

interface SelectableRow {
  key: string;
  modelRef: string | undefined;
  displayName: string;
  isInherit?: boolean;
  model?: ModelWithOptionalMeta;
  starred?: boolean;
  unavailable?: boolean;
}

interface InnerProps extends Omit<QuickModelEffortPopoverProps, 'state' | 'deviceId' | 'botId'> {
  state: BotModelConfigState;
}

function QuickModelEffortPopoverInner({
  state,
  api,
  identity,
  fallbackBot,
  connectedToCenter = true,
  disabled = false,
  onOpenFullSettings,
  onModelSwitched,
  open: controlledOpen,
  onOpenChange,
  align = 'start',
  side = 'top',
  className = '',
  ref,
}: InnerProps) {
  const t = useText();
  const isCoarse = useCoarsePointer();
  const popoverId = useId();
  const listboxId = useId();
  const titleId = useId();

  const isControlled = controlledOpen !== undefined;
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = isControlled ? controlledOpen : uncontrolledOpen;

  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [pendingStar, setPendingStar] = useState<string | null>(null);
  const [starError, setStarError] = useState('');
  const [popoverStyle, setPopoverStyle] = useState<CSSProperties>({ visibility: 'hidden' });

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const pendingSwitchRef = useRef<{
    prevName: string;
    nextName: string;
    baseRevision: number;
  } | null>(null);
  const onModelSwitchedRef = useRef(onModelSwitched);
  onModelSwitchedRef.current = onModelSwitched;

  const { config, catalog, draft, busy } = state;
  const models = useMemo(
    () => (catalog?.models ?? []) as ModelWithOptionalMeta[],
    [catalog?.models],
  );
  const starredSet = useMemo(
    () => new Set(catalog?.starredModels ?? []),
    [catalog?.starredModels],
  );

  const fallbackSummary = useMemo(
    () => (fallbackBot ? formatBotModelSummary(fallbackBot, { connectedToCenter, t }) : null),
    [fallbackBot, connectedToCenter, t],
  );

  const effectiveModelRef =
    typeof draft.modelRef === 'string' && draft.modelRef.trim()
      ? draft.modelRef
      : draft.modelRef === null
        ? null
        : (config?.global.modelRef
          ?? config?.effective.modelRef
          ?? fallbackBot?.resolvedModel?.effectiveModelRef
          ?? (typeof fallbackBot?.modelRef === 'string' && fallbackBot.modelRef.trim() ? fallbackBot.modelRef.trim() : null));

  const effectiveModelEntry = useMemo(
    () => (effectiveModelRef ? models.find((m) => m.modelRef === effectiveModelRef) : undefined),
    [models, effectiveModelRef],
  );

  const effectiveModelName =
    effectiveModelEntry?.name
    ?? (effectiveModelRef === fallbackBot?.resolvedModel?.effectiveModelRef
      ? fallbackBot?.resolvedModel?.effectiveModelName ?? null
      : null)
    ?? (effectiveModelRef ? shortModelNameFromRef(effectiveModelRef) : '');

  const effectiveUnavailable =
    effectiveModelEntry?.available === false
    || (!effectiveModelEntry && fallbackBot?.resolvedModel?.available === false);

  const selectedOverrideRef = typeof draft.modelRef === 'string' && draft.modelRef.trim() ? draft.modelRef : undefined;

  const globalDefaultName = useMemo(() => {
    const refStr = config?.global.modelRef;
    if (!refStr) return '';
    return models.find((m) => m.modelRef === refStr)?.name ?? shortModelNameFromRef(refStr);
  }, [config?.global.modelRef, models]);

  const showThinking = Boolean(
    config
    && effectiveModelRef
    && (effectiveModelEntry ? effectiveModelEntry.reasoning !== false : true),
  );

  const draftThinking =
    typeof draft.thinkingLevel === 'string' && draft.thinkingLevel.trim()
      ? draft.thinkingLevel.trim()
      : undefined;

  const effectiveThinking =
    draftThinking
    ?? (typeof config?.global.thinkingLevel === 'string' && config.global.thinkingLevel.trim()
      ? config.global.thinkingLevel.trim()
      : undefined)
    ?? (typeof config?.effective.thinkingLevel === 'string' && config.effective.thinkingLevel.trim()
      ? config.effective.thinkingLevel.trim()
      : undefined);

  const thinkingValue = draftThinking ?? INHERIT_VALUE;

  const thinkingOptions = useMemo(() => {
    if (!config) return [];
    const globalLevel =
      typeof config.global.thinkingLevel === 'string' && config.global.thinkingLevel.trim()
        ? config.global.thinkingLevel.trim()
        : undefined;
    const opts: Array<{ value: string; label: string; hint?: string }> = [
      {
        value: INHERIT_VALUE,
        label: t('默认', 'Default'),
        hint: globalLevel ? thinkingLevelLabel(globalLevel, t) : undefined,
      },
    ];
    if (draftThinking && !(STANDARD_THINKING_LEVELS as readonly string[]).includes(draftThinking)) {
      opts.push({ value: draftThinking, label: thinkingLevelLabel(draftThinking, t) });
    }
    for (const level of STANDARD_THINKING_LEVELS) {
      opts.push({ value: level, label: thinkingLevelLabel(level, t) });
    }
    return opts;
  }, [config, draftThinking, t]);

  // Sync when bot_directory updates externally (e.g. modified on another device or by a bot tool).
  const fallbackEffectiveRef = fallbackBot?.resolvedModel ? (fallbackBot.resolvedModel.effectiveModelRef ?? null) : undefined;
  const prevFallbackEffectiveRef = useRef<string | null | undefined>(fallbackEffectiveRef);
  useEffect(() => {
    if (fallbackEffectiveRef === undefined || !config || state.busy) return;
    const prev = prevFallbackEffectiveRef.current;
    prevFallbackEffectiveRef.current = fallbackEffectiveRef;
    if (prev === undefined || fallbackEffectiveRef === prev) return;
    if (fallbackEffectiveRef === (config.effective.modelRef ?? null)) return;
    void state.reload();
  }, [fallbackEffectiveRef, config, state]);

  // Emit `onModelSwitched` strictly after CAS revision commits with no error.
  useEffect(() => {
    const pending = pendingSwitchRef.current;
    if (!pending) return;
    if (state.error || state.oauthRevoked || state.notConnected) {
      pendingSwitchRef.current = null;
      return;
    }
    if (config && config.revision !== pending.baseRevision) {
      pendingSwitchRef.current = null;
      const committedRef = config.effective.modelRef ?? config.overrides.modelRef ?? config.global.modelRef ?? null;
      const committedName = committedRef
        ? (models.find((m) => m.modelRef === committedRef)?.name ?? shortModelNameFromRef(committedRef))
        : pending.nextName;
      if (pending.prevName !== committedName) {
        onModelSwitchedRef.current?.(pending.prevName, committedName);
      }
    }
  }, [config, models, state.error, state.oauthRevoked, state.notConnected]);

  const setTriggerNode = useCallback(
    (node: HTMLButtonElement | null) => {
      triggerRef.current = node;
      assignRef(ref, node);
    },
    [ref],
  );

  const setOpenState = useCallback(
    (next: boolean, restoreFocus = false) => {
      if (!isControlled) {
        setUncontrolledOpen(next);
      }
      onOpenChange?.(next);
      if (!next) {
        setQuery('');
        setStarError('');
        if (restoreFocus) {
          requestAnimationFrame(() => {
            triggerRef.current?.focus({ preventScroll: true });
          });
        }
      }
    },
    [isControlled, onOpenChange],
  );

  const { starredRows, otherRows, allRows } = useMemo(() => {
    const trimmed = query.trim();
    const scored = models
      .map((model, idx) => ({ model, idx, score: scoreModelMatch(trimmed, model) }))
      .filter((entry) => entry.score > 0);

    if (trimmed) {
      scored.sort((a, b) => (b.score - a.score) || (a.idx - b.idx));
    }

    const starred: SelectableRow[] = [];
    const rest: SelectableRow[] = [];
    for (const { model } of scored) {
      const isStarred = starredSet.has(model.modelRef);
      const row: SelectableRow = {
        key: model.modelRef,
        modelRef: model.modelRef,
        displayName: model.name,
        model,
        starred: isStarred,
        unavailable: model.available === false,
      };
      if (isStarred) starred.push(row);
      else rest.push(row);
    }

    const inheritRow: SelectableRow | null =
      config && (!trimmed || fuzzyScoreString(trimmed, t('跟随全局默认 default global', 'Follow global default')) > 0)
        ? {
            key: INHERIT_VALUE,
            modelRef: undefined,
            displayName: globalDefaultName || t('全局默认', 'Global default'),
            isInherit: true,
          }
        : null;

    const combined: SelectableRow[] = [
      ...(inheritRow ? [inheritRow] : []),
      ...starred,
      ...rest,
    ];

    return {
      starredRows: starred,
      otherRows: rest,
      allRows: combined,
    };
  }, [config, globalDefaultName, models, query, starredSet, t]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query, open]);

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
      200,
      Math.min(bounds.height - POPOVER_GAP, Math.max(spaceAbove, spaceBelow) - POPOVER_GAP),
    );
    const maxHeight = Math.min(480, availableVertical);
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
      if (!isCoarse) {
        searchInputRef.current?.focus({ preventScroll: true });
      } else {
        popoverRef.current?.focus({ preventScroll: true });
      }
    });
    return () => cancelAnimationFrame(rafId);
  }, [open, computePosition, isCoarse]);

  useTopLayerClose(open, {
    kind: 'floating',
    getElement: () => popoverRef.current,
    onClose: () => setOpenState(false, true),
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
      setOpenState(false, false);
    };
    window.addEventListener('pointerdown', handlePointerDown, true);
    return () => window.removeEventListener('pointerdown', handlePointerDown, true);
  }, [open, setOpenState]);

  const handleSelectRow = useCallback(
    (row: SelectableRow) => {
      if (busy || disabled) return;
      const isAlreadySelected = row.isInherit
        ? selectedOverrideRef === undefined
        : selectedOverrideRef === row.modelRef;
      if (isAlreadySelected) {
        setOpenState(false, true);
        return;
      }
      pendingSwitchRef.current = {
        prevName: effectiveModelName || effectiveModelRef || '',
        nextName: row.displayName,
        baseRevision: config?.revision ?? -1,
      };
      void state.selectModelRef(row.modelRef);
    },
    [busy, config?.revision, disabled, effectiveModelName, effectiveModelRef, selectedOverrideRef, setOpenState, state],
  );

  const handleToggleStar = useCallback(
    async (modelRef: string, starred: boolean) => {
      if (!api || !identity || pendingStar) return;
      setPendingStar(modelRef);
      setStarError('');
      try {
        const result = await api.broker(identity, 'center_model_star_set', { modelRef, starred: !starred });
        state.setStarredModels(result.starredModels);
      } catch (failure) {
        setStarError(errorText(failure));
      } finally {
        setPendingStar(null);
      }
    },
    [api, identity, pendingStar, state],
  );

  const handlePopoverKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setOpenState(false, true);
        return;
      }
      if (allRows.length === 0) return;
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        const next = (activeIndex + 1) % allRows.length;
        setActiveIndex(next);
        optionRefs.current[next]?.scrollIntoView({ block: 'nearest' });
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        const next = (activeIndex - 1 + allRows.length) % allRows.length;
        setActiveIndex(next);
        optionRefs.current[next]?.scrollIntoView({ block: 'nearest' });
      } else if (event.key === 'Enter' && document.activeElement === searchInputRef.current) {
        event.preventDefault();
        const target = allRows[Math.min(activeIndex, allRows.length - 1)];
        if (target) handleSelectRow(target);
      }
    },
    [activeIndex, allRows, handleSelectRow, setOpenState],
  );

  const isWarn = Boolean(
    state.oauthRevoked
    || state.notConnected
    || effectiveUnavailable
    || (!state.loading && !effectiveModelRef)
    || (!config && fallbackSummary?.tone === 'warn'),
  );

  const triggerModelText =
    effectiveModelName
    || (state.loading
      ? t('读取模型…', 'Loading model…')
      : fallbackSummary?.headerText ?? t('未配置模型', 'No model'));

  const triggerThinkingText =
    showThinking && effectiveThinking ? thinkingLevelLabel(effectiveThinking, t) : '';

  const triggerFullLabel = triggerThinkingText
    ? `${triggerModelText} · ${triggerThinkingText}`
    : triggerModelText;

  const inheritRow = allRows.length > 0 && allRows[0].isInherit ? allRows[0] : null;
  const rowIndexByKey = useMemo(() => {
    const map = new Map<string, number>();
    allRows.forEach((row, idx) => map.set(row.key, idx));
    return map;
  }, [allRows]);

  const renderModelRow = (row: SelectableRow) => {
    const idx = rowIndexByKey.get(row.key) ?? 0;
    const selected = row.isInherit
      ? selectedOverrideRef === undefined
      : selectedOverrideRef === row.modelRef;
    const isActive = idx === activeIndex;
    const model = row.model;
    const provider = model ? providerOf(model) : '';
    const ctxText = model && model.contextWindow > 0 ? formatContextWindow(model.contextWindow) : '';
    const canStar = Boolean(api && identity && model);

    return (
      <div
        key={row.key}
        className={`ce-model-row${selected ? ' is-selected' : ''}${isActive ? ' is-active' : ''}${row.unavailable ? ' is-unavailable' : ''}`}
      >
        <button
          ref={(el) => { optionRefs.current[idx] = el; }}
          id={`${listboxId}-${idx}`}
          type="button"
          role="option"
          aria-selected={selected}
          disabled={busy || disabled}
          className="ce-model-row-main"
          onMouseEnter={() => setActiveIndex(idx)}
          onClick={() => handleSelectRow(row)}
        >
          <span className="ce-model-row-check" aria-hidden="true">
            {selected ? <Check size={14} /> : null}
          </span>
          <span className="ce-model-row-copy">
            <span className="ce-model-row-title">
              {row.isInherit ? t('跟随全局默认', 'Follow global default') : row.displayName}
            </span>
            <span className="ce-model-row-sub">
              {row.isInherit
                ? (globalDefaultName
                    ? t(`当前默认：${globalDefaultName}`, `Current default: ${globalDefaultName}`)
                    : t('未设置全局默认模型', 'No global default configured'))
                : [provider, ctxText].filter(Boolean).join(' · ')}
            </span>
          </span>
          {row.unavailable ? (
            <span className="ce-model-badge is-warn">{t('不可用', 'Unavailable')}</span>
          ) : null}
        </button>

        {canStar && model ? (
          <button
            type="button"
            className={`ce-model-star-btn${row.starred ? ' is-starred' : ''}`}
            aria-label={row.starred ? t(`取消收藏 ${model.name}`, `Unstar ${model.name}`) : t(`收藏 ${model.name}`, `Star ${model.name}`)}
            aria-pressed={Boolean(row.starred)}
            disabled={pendingStar === model.modelRef}
            onClick={(event) => {
              event.stopPropagation();
              void handleToggleStar(model.modelRef, Boolean(row.starred));
            }}
          >
            <Star size={13} fill={row.starred ? 'currentColor' : 'none'} aria-hidden="true" />
          </button>
        ) : null}
      </div>
    );
  };

  const portalTarget = typeof document !== 'undefined' ? document.body : null;

  return (
    <span className={['ce-model-anchor', className].filter(Boolean).join(' ')}>
      <button
        ref={setTriggerNode}
        type="button"
        disabled={disabled}
        className={`ce-model-trigger${isWarn ? ' is-warn' : ''}${open ? ' is-open' : ''}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        aria-label={t(`模型与思考强度：${triggerFullLabel}`, `Model & thinking level: ${triggerFullLabel}`)}
        title={triggerFullLabel}
        onClick={() => setOpenState(!open, false)}
      >
        <span className="ce-model-trigger-icon" aria-hidden="true">
          {state.saving ? (
            <Loader2 size={13} className="ce-spin" />
          ) : isWarn ? (
            <AlertTriangle size={13} />
          ) : (
            <Cpu size={13} />
          )}
        </span>
        <span className="ce-model-trigger-name">{triggerModelText}</span>
        {triggerThinkingText ? (
          <>
            <span className="ce-model-trigger-dot" aria-hidden="true">·</span>
            <span className="ce-model-trigger-effort">{triggerThinkingText}</span>
          </>
        ) : null}
        <ChevronDown size={13} className={`ce-model-trigger-chevron${open ? ' is-open' : ''}`} aria-hidden="true" />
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
              className="ce-popover ce-model-popover"
              style={popoverStyle}
              onKeyDown={handlePopoverKeyDown}
            >
              <span id={titleId} className="sr-only">{t('快速切换模型与思考强度', 'Quick model & thinking level switcher')}</span>

              <div className="ce-model-search">
                <Search size={14} className="ce-model-search-icon" aria-hidden="true" />
                <input
                  ref={searchInputRef}
                  type="text"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={t('搜索模型…', 'Search models…')}
                  aria-label={t('搜索模型', 'Search models')}
                  role="combobox"
                  aria-expanded="true"
                  aria-autocomplete="list"
                  aria-controls={listboxId}
                  aria-activedescendant={!state.loading && allRows.length > 0 ? `${listboxId}-${Math.min(activeIndex, allRows.length - 1)}` : undefined}
                />
                {query ? (
                  <button
                    type="button"
                    className="ce-model-search-clear"
                    aria-label={t('清空搜索', 'Clear search')}
                    onClick={() => {
                      setQuery('');
                      searchInputRef.current?.focus();
                    }}
                  >
                    <X size={16} aria-hidden="true" />
                  </button>
                ) : null}
                <button type="button" className="ce-model-close" onClick={() => setOpenState(false, true)}>
                  {t('关闭', 'Close')}
                </button>
              </div>

              {state.oauthRevoked ? (
                <div className="ce-model-notice is-warn">
                  <span>{t('中心授权已失效，请在设置中重新扫码绑定中心。', 'Center authorization expired. Please re-bind in Settings.')}</span>
                  <button type="button" className="ce-model-inline-btn" disabled={busy} onClick={() => void state.reload()}>
                    <RefreshCw size={12} aria-hidden="true" />
                    {t('重试', 'Retry')}
                  </button>
                </div>
              ) : state.notConnected ? (
                <div className="ce-model-notice is-warn">
                  <span>{t('当前未连接中心，暂无法切换模型。', 'Not connected to Center; model switching is unavailable.')}</span>
                </div>
              ) : null}

              {state.error || starError ? (
                <div className="ce-model-notice is-danger" role="alert">
                  <span>{state.error || starError}</span>
                  <button
                    type="button"
                    className="ce-model-inline-btn"
                    aria-label={t('关闭提示', 'Dismiss')}
                    onClick={() => {
                      if (state.error) state.dismissError();
                      if (starError) setStarError('');
                    }}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                </div>
              ) : null}

              <div
                id={listboxId}
                role="listbox"
                aria-label={t('可选模型列表', 'Available models')}
                className="ce-model-list"
              >
                {state.loading ? (
                  <div className="ce-model-empty">
                    <Loader2 size={15} className="ce-spin" aria-hidden="true" />
                    <span>{t('正在加载模型列表…', 'Loading models…')}</span>
                  </div>
                ) : !state.oauthRevoked && !state.notConnected && models.length === 0 ? (
                  <div className="ce-model-empty">
                    <span>{t('尚未配置可用模型或服务商', 'No models or providers configured yet')}</span>
                  </div>
                ) : allRows.length === 0 ? (
                  <div className="ce-model-empty">
                    <span>{t('没有匹配的模型', 'No matching models')}</span>
                  </div>
                ) : (
                  <>
                    {inheritRow ? (
                      <div className="ce-model-group">{renderModelRow(inheritRow)}</div>
                    ) : null}

                    {starredRows.length > 0 ? (
                      <div className="ce-model-group">
                        <div className="ce-model-group-head">{t('★ 已收藏', '★ Starred')}</div>
                        {starredRows.map(renderModelRow)}
                      </div>
                    ) : null}

                    {otherRows.length > 0 ? (
                      <div className="ce-model-group">
                        {starredRows.length > 0 || inheritRow ? (
                          <div className="ce-model-group-head">{t('全部模型', 'All models')}</div>
                        ) : null}
                        {otherRows.map(renderModelRow)}
                      </div>
                    ) : null}
                  </>
                )}
              </div>

              {showThinking && thinkingOptions.length > 0 ? (
                <div className="ce-model-effort-section">
                  <div className="ce-model-effort-head">
                    <span>{t('思考强度', 'Thinking level')}</span>
                    {state.saving ? (
                      <span className="ce-model-save-hint" aria-live="polite">{t('保存中…', 'Saving…')}</span>
                    ) : state.notice ? (
                      <span className="ce-model-save-hint is-ok" aria-live="polite">✓ {state.notice}</span>
                    ) : null}
                  </div>
                  <div
                    className="ce-model-effort-chips"
                    role="radiogroup"
                    aria-label={t('思考强度', 'Thinking level')}
                  >
                    {thinkingOptions.map((opt) => {
                      const active = thinkingValue === opt.value;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          disabled={busy || disabled}
                          className={`ce-model-effort-chip${active ? ' is-active' : ''}`}
                          onClick={() => void state.selectThinkingLevel(opt.value === INHERIT_VALUE ? undefined : opt.value)}
                        >
                          <span>{opt.label}</span>
                          {opt.hint ? <span className="ce-model-effort-hint">{opt.hint}</span> : null}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : null}

              {onOpenFullSettings || (!showThinking && (state.saving || state.notice)) ? (
                <div className="ce-model-footer">
                  {!showThinking ? (
                    <span className="ce-model-save-hint" aria-live="polite">
                      {state.saving ? t('保存中…', 'Saving…') : state.notice ? `✓ ${state.notice}` : ''}
                    </span>
                  ) : <span />}
                  {onOpenFullSettings ? (
                    <button
                      type="button"
                      className="ce-model-more-link"
                      onClick={() => {
                        setOpenState(false, false);
                        onOpenFullSettings();
                      }}
                    >
                      <SlidersHorizontal size={12} aria-hidden="true" />
                      <span>{t('更多模型设置…', 'More model settings…')}</span>
                      <ChevronRight size={12} aria-hidden="true" />
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>,
            portalTarget,
          )
        : null}
    </span>
  );
}

interface ManagedProps extends Omit<QuickModelEffortPopoverProps, 'state'> {
  api: DesktopPanelApi;
  identity: DesktopIdentity;
  deviceId: string;
  botId: string;
}

function QuickModelEffortPopoverManaged({
  api,
  identity,
  deviceId,
  botId,
  ...rest
}: ManagedProps) {
  const state = useBotModelConfig(api, identity, deviceId, botId);
  return <QuickModelEffortPopoverInner state={state} api={api} identity={identity} {...rest} />;
}

/**
 * Compact borderless-ghost composer model & thinking-level quick switcher.
 * Accepts either a pre-existing `BotModelConfigState` (`state`) OR `(api, identity, deviceId, botId)`
 * to manage `useBotModelConfig` directly. Falls back cleanly to a quiet trigger if offline/unbound.
 */
export function QuickModelEffortPopover(props: QuickModelEffortPopoverProps) {
  const t = useText();
  const {
    state,
    api,
    identity,
    deviceId,
    botId,
    fallbackBot,
    connectedToCenter,
    disabled = false,
    onOpenFullSettings,
    className = '',
    ref,
    ...restProps
  } = props;

  if (state) {
    return (
      <QuickModelEffortPopoverInner
        {...restProps}
        state={state}
        api={api}
        identity={identity}
        fallbackBot={fallbackBot}
        connectedToCenter={connectedToCenter}
        disabled={disabled}
        onOpenFullSettings={onOpenFullSettings}
        className={className}
        ref={ref}
      />
    );
  }

  if (api && identity && deviceId && botId) {
    return (
      <QuickModelEffortPopoverManaged
        {...restProps}
        api={api}
        identity={identity}
        deviceId={deviceId}
        botId={botId}
        fallbackBot={fallbackBot}
        connectedToCenter={connectedToCenter}
        disabled={disabled}
        onOpenFullSettings={onOpenFullSettings}
        className={className}
        ref={ref}
      />
    );
  }

  const summary = fallbackBot ? formatBotModelSummary(fallbackBot, { connectedToCenter: connectedToCenter ?? false, t }) : null;
  const label = summary?.needsCenterBind ? t('模型', 'Model') : summary?.headerText ?? t('未配置模型', 'No model');
  const isWarn = !summary || summary.tone === 'warn';

  return (
    <span className={['ce-model-anchor', className].filter(Boolean).join(' ')}>
      <button
        ref={ref}
        type="button"
        disabled={disabled || !onOpenFullSettings}
        className={`ce-model-trigger${isWarn ? ' is-warn' : ''}`}
        aria-label={t(`模型：${label}`, `Model: ${label}`)}
        title={summary?.needsCenterBind ? t('连接中心后查看模型', 'Connect to Center to view the model') : summary?.primaryText ?? label}
        onClick={() => onOpenFullSettings?.()}
      >
        <span className="ce-model-trigger-icon" aria-hidden="true">
          {isWarn ? <AlertTriangle size={13} /> : <Cpu size={13} />}
        </span>
        <span className="ce-model-trigger-name">{label}</span>
      </button>
    </span>
  );
}
