// Bot 设置共用的 UI 原语；.bs- 样式集中在 bot-settings.css。
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ArrowLeft, Check, ChevronDown, ChevronRight, Loader2, Search, X } from 'lucide-react';
import { Switch as UiSwitch } from '../components/ui';
import { registerOverlayBackHandler } from '../components/ui/overlayStack';
import { useText } from '../ui';
import './bot-settings.css';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

/* ------------------------------------------------------------------ */
/* Sheet 外壳                                                          */
/* ------------------------------------------------------------------ */

interface BackEntry {
  fn: () => void;
}

interface SettingsSheetContextValue {
  registerBack: (entry: BackEntry) => () => void;
}

const SettingsSheetContext = createContext<SettingsSheetContextValue | null>(null);

/**
 * 在 SettingsSheet 内的二级子视图注册返回回调。
 * 返回 true 表示当前位于 SettingsSheet 中（由 Sheet 头部统一显示返回箭头并接管 Esc / 系统返回）。
 */
export function useSettingsSheetBack(handler: (() => void) | null): boolean {
  const ctx = useContext(SettingsSheetContext);
  const handlerRef = useRef(handler);
  handlerRef.current = handler;
  const active = Boolean(handler);

  useEffect(() => {
    if (!ctx || !active) return;
    const entry: BackEntry = { fn: () => handlerRef.current?.() };
    return ctx.registerBack(entry);
  }, [ctx, active]);

  return Boolean(ctx);
}

export interface SettingsSheetProps {
  title: string;
  /** 标题下方一行弱化说明（可选）。 */
  subtitle?: ReactNode;
  onClose(): void;
  /** 提供时在左上角显示返回箭头（用于页面内二级视图）。Esc 与系统返回优先触发返回。 */
  onBack?: () => void;
  /** 固定在底部的操作区。 */
  footer?: ReactNode;
  children: ReactNode;
}

/** 底部弹出的全高设置面板：抓手 + 居中标题 + 关闭，内容区滚动，底部操作区固定。 */
export function SettingsSheet({ title, subtitle, onClose, onBack, footer, children }: SettingsSheetProps) {
  const t = useText();
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const previousActiveRef = useRef<HTMLElement | null>(null);
  const openRafRef = useRef<number | null>(null);
  const [backStack, setBackStack] = useState<BackEntry[]>([]);
  const registerBack = useCallback((entry: BackEntry) => {
    setBackStack(prev => [...prev, entry]);
    return () => {
      setBackStack(prev => prev.filter(item => item !== entry));
    };
  }, []);
  const contextValue = useMemo(() => ({ registerBack }), [registerBack]);
  const effectiveOnBack = backStack.length > 0 ? backStack[backStack.length - 1].fn : onBack;
  const effectiveOnBackRef = useRef(effectiveOnBack);
  effectiveOnBackRef.current = effectiveOnBack;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useIsomorphicLayoutEffect(() => {
    if (typeof document === 'undefined') return;
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (active && active !== document.body && !sheetRef.current?.contains(active)) {
      previousActiveRef.current = active;
    }
    return () => {
      if (openRafRef.current !== null && typeof window !== 'undefined') {
        window.cancelAnimationFrame(openRafRef.current);
        openRafRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    return registerOverlayBackHandler(() => {
      (effectiveOnBackRef.current ?? onCloseRef.current)();
    });
  }, []);

  return (
    <SettingsSheetContext.Provider value={contextValue}>
      <DialogPrimitive.Root
        open
        onOpenChange={nextOpen => {
          if (!nextOpen) onCloseRef.current();
        }}
      >
        <DialogPrimitive.Portal>
          <DialogPrimitive.Overlay className="bs-backdrop" />
          <DialogPrimitive.Content
            ref={sheetRef}
            data-ui-dialog="open"
            className="bs-sheet"
            onEscapeKeyDown={event => {
              event.preventDefault();
              event.stopPropagation();
              if (effectiveOnBackRef.current) {
                effectiveOnBackRef.current();
              } else {
                onCloseRef.current();
              }
            }}
            onOpenAutoFocus={event => {
              event.preventDefault();
              if (typeof window !== 'undefined') {
                if (openRafRef.current !== null) {
                  window.cancelAnimationFrame(openRafRef.current);
                }
                openRafRef.current = window.requestAnimationFrame(() => {
                  openRafRef.current = null;
                  const sheet = sheetRef.current;
                  if (sheet && !sheet.contains(document.activeElement)) {
                    sheet.focus({ preventScroll: true });
                  }
                });
              }
            }}
            onCloseAutoFocus={event => {
              const target = previousActiveRef.current;
              previousActiveRef.current = null;
              if (target && target !== document.body && target.isConnected) {
                event.preventDefault();
                target.focus({ preventScroll: true });
              }
            }}
          >
            <div className="bs-grabber" aria-hidden="true" />
            <header className="bs-header">
              <div className="bs-header-side">
                {effectiveOnBack ? (
                  <button type="button" className="bs-icon-btn ui-icon-btn is-ghost" aria-label={t('返回', 'Back')} onClick={effectiveOnBack}>
                    <ArrowLeft aria-hidden="true" />
                  </button>
                ) : null}
              </div>
              <div className="bs-header-title">
                <DialogPrimitive.Title>{title}</DialogPrimitive.Title>
                {subtitle ? <DialogPrimitive.Description>{subtitle}</DialogPrimitive.Description> : null}
              </div>
              <div className="bs-header-side is-end">
                <DialogPrimitive.Close type="button" className="bs-icon-btn ui-icon-btn is-ghost" aria-label={t('关闭', 'Close')}>
                  <X aria-hidden="true" />
                </DialogPrimitive.Close>
              </div>
            </header>
            {subtitle ? null : <DialogPrimitive.Description className="sr-only">{title}</DialogPrimitive.Description>}
            <div className="bs-body">{children}</div>
            {footer ? <footer className="bs-footer">{footer}</footer> : null}
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      </DialogPrimitive.Root>
    </SettingsSheetContext.Provider>
  );
}

/* ------------------------------------------------------------------ */
/* 分组与行                                                            */
/* ------------------------------------------------------------------ */

export interface SectionProps {
  title?: ReactNode;
  /** 标题右侧的轻量操作（如“全部 / 插件”筛选、文字按钮）。 */
  action?: ReactNode;
  /** 分组下方的弱化说明。 */
  hint?: ReactNode;
  /** true 时不包卡片，直接渲染 children（用于 Chips、Segmented 等自带外观的控件）。 */
  bare?: boolean;
  children: ReactNode;
}

export function Section({ title, action, hint, bare = false, children }: SectionProps) {
  return (
    <section className="bs-section">
      {title || action ? (
        <div className="bs-section-head">
          {title ? <h3 className="bs-section-title">{title}</h3> : <span />}
          {action ? <div className="bs-section-action">{action}</div> : null}
        </div>
      ) : null}
      {bare ? children : <div className="bs-card">{children}</div>}
      {hint ? <p className="bs-section-hint">{hint}</p> : null}
    </section>
  );
}

export interface RowProps {
  icon?: ReactNode;
  title: ReactNode;
  subtitle?: ReactNode;
  /** 右侧附件（Badge、Switch、数值文字等）。 */
  trailing?: ReactNode;
  /** 有 onClick 时整行可点；若同时有 trailing，则主体与 trailing 分区，避免按钮嵌套。 */
  onClick?: () => void;
  /** 单选行：显示对勾并以 role=radio 暴露选中态。 */
  radio?: boolean;
  selected?: boolean;
  /** 右侧显示 > 箭头，表示进入下一级。 */
  chevron?: boolean;
  disabled?: boolean;
  /** 弱化（如全局未启用的能力）。 */
  muted?: boolean;
  ariaLabel?: string;
}

export function Row({ icon, title, subtitle, trailing, onClick, radio = false, selected = false, chevron = false, disabled = false, muted = false, ariaLabel }: RowProps) {
  const body = (
    <>
      {icon ? <span className="bs-row-icon" aria-hidden="true">{icon}</span> : null}
      <span className="bs-row-text">
        <span className="bs-row-title">{title}</span>
        {subtitle ? <span className="bs-row-sub">{subtitle}</span> : null}
      </span>
    </>
  );
  const marks = (
    <>
      {radio ? <span className={`bs-row-check${selected ? ' is-on' : ''}`} aria-hidden="true">{selected ? <Check aria-hidden="true" /> : null}</span> : null}
      {chevron ? <ChevronRight className="bs-row-chevron" aria-hidden="true" /> : null}
    </>
  );
  const cls = `bs-row${selected ? ' is-selected' : ''}${muted ? ' is-muted' : ''}${onClick ? ' is-clickable' : ''}`;
  // 有 trailing 时主体按钮与 trailing 分区，避免 radio 行 trailing 内含按钮时形成嵌套按钮；单选对勾保持在最右侧。
  if (onClick && trailing) {
    return (
      <div className={`${cls} is-split${radio ? ' is-radio' : ''}`}>
        <button
          type="button"
          className="bs-row-main"
          onClick={onClick}
          disabled={disabled}
          aria-label={ariaLabel}
          {...(radio ? { role: 'radio', 'aria-checked': selected } : {})}
        >
          {body}
          {!radio ? marks : null}
        </button>
        <div className="bs-row-trailing">{trailing}</div>
        {radio ? marks : null}
      </div>
    );
  }
  if (onClick) {
    return (
      <button
        type="button"
        className={cls}
        onClick={onClick}
        disabled={disabled}
        aria-label={ariaLabel}
        {...(radio ? { role: 'radio', 'aria-checked': selected } : {})}
      >
        {body}
        {trailing ? <span className="bs-row-trailing">{trailing}</span> : null}
        {marks}
      </button>
    );
  }
  return (
    <div className={cls} aria-label={ariaLabel}>
      {body}
      {trailing ? <span className="bs-row-trailing">{trailing}</span> : null}
      {marks}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* 控件                                                                */
/* ------------------------------------------------------------------ */

export interface SwitchProps {
  checked: boolean;
  onChange(next: boolean): void;
  label: string;
  disabled?: boolean;
}

/** iOS 风格拨动开关（role=switch）。点击不会冒泡到所在行。 */
export function Switch({ checked, onChange, label, disabled = false }: SwitchProps) {
  return (
    <UiSwitch
      checked={checked}
      onCheckedChange={onChange}
      label={label}
      disabled={disabled}
      onClick={event => event.stopPropagation()}
    />
  );
}

export interface ChoiceOption<V extends string> {
  value: V;
  label: ReactNode;
  /** 选项下方的极短补充（如“跟随默认”时显示默认值）。 */
  hint?: ReactNode;
}

export interface ChoiceProps<V extends string> {
  /** 当前值；为 undefined 或不在选项内时表示“无选中”。 */
  value: V | undefined;
  options: ChoiceOption<V>[];
  onChange(value: V): void;
  label: string;
  disabled?: boolean;
}

/** 等宽分段控件（2~4 项）。 */
export function Segmented<V extends string>({ value, options, onChange, label, disabled = false }: ChoiceProps<V>) {
  return (
    <div className="bs-segmented ui-segmented" role="radiogroup" aria-label={label}>
      {options.map(option => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={value === option.value}
          className={`ui-segmented-item${value === option.value ? ' is-active' : ''}`}
          disabled={disabled}
          onClick={() => onChange(option.value)}
        >
          <span className="bs-segmented-label">{option.label}</span>
          {option.hint ? <span className="bs-segmented-hint">{option.hint}</span> : null}
        </button>
      ))}
    </div>
  );
}

/** 可换行的胶囊单选组（选项较多时使用，例如思考强度、能力类型筛选）。 */
export function Chips<V extends string>({ value, options, onChange, label, disabled = false }: ChoiceProps<V>) {
  return (
    <div className="bs-chips ui-chips" role="radiogroup" aria-label={label}>
      {options.map(option => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={value === option.value}
          className={`bs-chip ui-chip${value === option.value ? ' is-active' : ''}`}
          disabled={disabled}
          onClick={() => onChange(option.value)}
        >
          {option.label}
          {option.hint ? <span className="bs-chip-hint">{option.hint}</span> : null}
        </button>
      ))}
    </div>
  );
}

export function SearchField({ value, onChange, placeholder }: { value: string; onChange(value: string): void; placeholder: string }) {
  const t = useText();
  return (
    <div className="bs-search">
      <label>
        <Search aria-hidden="true" />
        <input type="search" value={value} placeholder={placeholder} aria-label={placeholder} onChange={event => onChange(event.target.value)} />
      </label>
      {value ? (
        <button type="button" className="bs-search-clear ui-icon-btn is-ghost" aria-label={t('清除', 'Clear')} onClick={() => onChange('')}>
          <X aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}

export type BadgeTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger';

export function Badge({ tone = 'neutral', children }: { tone?: BadgeTone; children: ReactNode }) {
  return <span className={`bs-badge is-${tone}`}>{children}</span>;
}

/** 状态圆点 + 文字，用于设备在线、应用状态等一行摘要。 */
export function StatusLine({ tone = 'neutral', children, trailing }: { tone?: BadgeTone; children: ReactNode; trailing?: ReactNode }) {
  return (
    <div className={`bs-status is-${tone}`} role="status">
      <span className="bs-status-dot" aria-hidden="true" />
      <span className="bs-status-text">{children}</span>
      {trailing ? <span className="bs-status-trailing">{trailing}</span> : null}
    </div>
  );
}

/** 折叠区：默认收起，用于诊断、配置来源等低频信息。 */
export function Disclosure({
  title,
  summary,
  children,
  defaultOpen = false,
}: {
  title: ReactNode;
  summary?: ReactNode;
  children: ReactNode;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const id = useId();
  return (
    <div className={`bs-disclosure${open ? ' is-open' : ''}`}>
      <button type="button" className="bs-disclosure-toggle" aria-expanded={open} aria-controls={id} onClick={() => setOpen(value => !value)}>
        <span>{title}</span>
        <span className="bs-disclosure-right">
          {summary ? <span className="bs-disclosure-summary">{summary}</span> : null}
          <ChevronDown className="bs-disclosure-chevron" aria-hidden="true" />
        </span>
      </button>
      {open ? <div id={id} className="bs-disclosure-body">{children}</div> : null}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* 状态块                                                              */
/* ------------------------------------------------------------------ */

export function LoadingState({ text }: { text?: string }) {
  const t = useText();
  return (
    <div className="bs-state" role="status">
      <Loader2 className="bs-spin" aria-hidden="true" />
      <span>{text ?? t('正在加载…', 'Loading…')}</span>
    </div>
  );
}

export function EmptyState({
  icon,
  title,
  hint,
  action,
}: {
  icon?: ReactNode;
  title: ReactNode;
  hint?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="bs-state">
      {icon ? <span className="bs-state-icon" aria-hidden="true">{icon}</span> : null}
      <span className="bs-state-title">{title}</span>
      {hint ? <span className="bs-state-hint">{hint}</span> : null}
      {action ? <div className="bs-state-action">{action}</div> : null}
    </div>
  );
}
