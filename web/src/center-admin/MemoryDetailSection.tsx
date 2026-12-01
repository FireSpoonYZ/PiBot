import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type * as React from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  FileCheck2,
  Info,
  Loader2,
  RefreshCw,
  ShieldAlert,
  X,
} from 'lucide-react';
import { LabelStack } from '../layout';
import {
  formatMemoryModeLabel,
  getCrossBackendSwitchNotice,
  normalizeHindsightDraft,
  validateHindsightBaseUrl,
} from '../memory/memoryHelpers';
import { MemorySegmentedControl } from '../memory/MemorySegmentedControl';
import type {
  HindsightProbeInput,
  MemoryCredentialSlot,
  MemoryMode,
  MemoryPolicyBotSummary,
  MemoryPolicyView,
  PutMemoryPolicyInput,
} from '../memory/types';
import '../memory/memory-ui.css';
import { useText } from '../ui';
import { CaSwitch } from './primitives';
import { CredentialField } from './SchemaConfigForm';
import { CenterApiError, errorMessage } from './transport';
import type { CenterApi } from './transport';

type TranslateFn = (zh: string, en: string) => string;

interface HindsightDraft {
  baseUrl: string;
  apiKeyRef: string;
  projectId: string;
  agentUse: 'coding' | 'conversation';
  mode: 'read-write' | 'read-only';
  sharedMemory: boolean;
  timeoutMs: string;
  reflectTimeoutMs: string;
}

interface ProbeDisplayState {
  tone: 'muted' | 'live' | 'attention' | 'danger';
  text: string;
}

export interface MemoryDetailSectionProps {
  api: CenterApi;
  policy: MemoryPolicyView;
  onBack: () => void;
  onPolicyUpdated: (next: MemoryPolicyView) => void;
  onRefresh?: () => Promise<MemoryPolicyView>;
}

const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_REFLECT_TIMEOUT_MS = 30000;
const MAX_TIMEOUT_MS = 120000;

function extractHindsightDraft(
  config: Record<string, unknown> | null | undefined,
  credentialSlots?: readonly MemoryCredentialSlot[],
): HindsightDraft {
  const cfg = config ?? {};
  const baseUrl = typeof cfg.baseUrl === 'string' ? cfg.baseUrl : '';
  const slotRef =
    credentialSlots?.find(slot => slot.path === '/apiKeyRef' || slot.path === 'apiKeyRef')?.credentialRef ?? '';
  const apiKeyRef = typeof cfg.apiKeyRef === 'string' ? cfg.apiKeyRef : slotRef;
  const projectId =
    typeof cfg.projectId === 'string' && cfg.projectId.trim()
      ? cfg.projectId
      : typeof cfg.topic === 'string'
        ? cfg.topic
        : '';
  const agentUse = cfg.agentUse === 'conversation' ? 'conversation' : 'coding';
  const mode = cfg.mode === 'read-only' ? 'read-only' : 'read-write';
  const sharedMemory = cfg.sharedMemory === true;
  const timeoutMs =
    typeof cfg.timeoutMs === 'number' && Number.isFinite(cfg.timeoutMs) ? String(Math.trunc(cfg.timeoutMs)) : '';
  const reflectTimeoutMs =
    typeof cfg.reflectTimeoutMs === 'number' && Number.isFinite(cfg.reflectTimeoutMs)
      ? String(Math.trunc(cfg.reflectTimeoutMs))
      : '';

  return {
    baseUrl,
    apiKeyRef,
    projectId,
    agentUse,
    mode,
    sharedMemory,
    timeoutMs,
    reflectTimeoutMs,
  };
}

function parseTimeoutInput(
  raw: string,
  t: TranslateFn,
): { ok: true; value: number | undefined } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: undefined };
  if (!/^\d+$/.test(trimmed)) {
    return {
      ok: false,
      error: t('请输入 1 至 120000 之间的整数毫秒值。', 'Enter an integer between 1 and 120000 ms.'),
    };
  }
  const num = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(num) || num < 1 || num > MAX_TIMEOUT_MS) {
    return {
      ok: false,
      error: t('超时时间必须在 1 至 120000 毫秒之间。', 'Timeout must be between 1 and 120000 ms.'),
    };
  }
  return { ok: true, value: num };
}

function hindsightDraftsEqual(a: HindsightDraft, b: HindsightDraft): boolean {
  return (
    a.baseUrl.trim() === b.baseUrl.trim() &&
    a.apiKeyRef.trim() === b.apiKeyRef.trim() &&
    a.projectId.trim() === b.projectId.trim() &&
    a.agentUse === b.agentUse &&
    a.mode === b.mode &&
    a.sharedMemory === b.sharedMemory &&
    a.timeoutMs.trim() === b.timeoutMs.trim() &&
    a.reflectTimeoutMs.trim() === b.reflectTimeoutMs.trim()
  );
}

function describeUrlError(code: 'EMPTY' | 'INVALID_URL' | 'HTTPS_REQUIRED', t: TranslateFn): string {
  switch (code) {
    case 'EMPTY':
      return t('请填写有效的 Hindsight 服务地址（如 http://localhost:8888 或 https://…）后方可生效。', 'Enter a valid Hindsight server URL (e.g. http://localhost:8888 or https://…) before saving.');
    case 'HTTPS_REQUIRED':
      return t('非本机地址必须使用 https://（仅 localhost / 127.0.0.1 / [::1] 允许 http://）。', 'Remote Hindsight endpoints must use https:// (http:// is allowed only for localhost, 127.0.0.1, or [::1]).');
    default:
      return t('服务地址格式无效，请填写标准 URL 且不要包含用户名密码、查询参数或锚点。', 'Invalid URL format. Use a plain origin/path URL without credentials, query strings, or fragments.');
  }
}

function formatBotRuntimeStatus(bot: MemoryPolicyBotSummary, t: TranslateFn): string {
  if (bot.effectiveMode === 'off') {
    return t('未启用记忆 · 既有数据保留', 'Memory off · Data preserved');
  }
  const status = (bot.deploymentStatus || '').trim().toLowerCase();
  if (status === 'failed' || status === 'error') {
    return t('部署失败', 'Deployment failed');
  }
  if (bot.runtimeApplied) {
    return t('运行时已生效', 'Applied in runtime');
  }
  if (status === 'deployed' || status === 'applied' || status === 'ready' || status === 'enabled') {
    return t('已部署', 'Deployed');
  }
  if (
    status === 'stale' ||
    status === 'pending' ||
    status === 'installing' ||
    status === 'updating' ||
    status === 'syncing'
  ) {
    return t('等待同步至设备', 'Syncing to device');
  }
  if (status === 'unavailable') {
    return t('内置插件未就绪', 'Built-in plugin unavailable');
  }
  if (status === 'disabled') {
    return t('未启用', 'Disabled');
  }
  if (!status || status === 'not-deployed' || status === 'not_deployed' || status === 'none') {
    return bot.online ? t('待同步', 'Pending sync') : t('上线后自动同步', 'Syncs when online');
  }
  return bot.deploymentStatus;
}

export function MemoryDetailSection({
  api,
  policy,
  onBack,
  onPolicyUpdated,
  onRefresh,
}: MemoryDetailSectionProps): React.JSX.Element {
  const t = useText();
  const idPrefix = useId();
  const baseUrlInputRef = useRef<HTMLInputElement | null>(null);

  const savedHindsight = useMemo(
    () => extractHindsightDraft(policy.hindsight.globalConfig, policy.hindsight.credentialSlots),
    [policy.hindsight.credentialSlots, policy.hindsight.globalConfig],
  );

  const [draftMode, setDraftMode] = useState<MemoryMode>(policy.mode);
  const [draftHindsight, setDraftHindsight] = useState<HindsightDraft>(savedHindsight);
  const [urlTouched, setUrlTouched] = useState(false);
  const [saveAttempted, setSaveAttempted] = useState(false);
  const [switchNotice, setSwitchNotice] = useState('');
  const [advancedOpen, setAdvancedOpen] = useState(
    () => Boolean(savedHindsight.timeoutMs || savedHindsight.reflectTimeoutMs),
  );

  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [conflictDetected, setConflictDetected] = useState(false);
  const [saveSuccess, setSaveSuccess] = useState('');

  const [probing, setProbing] = useState(false);
  const [probeState, setProbeState] = useState<ProbeDisplayState | null>(null);

  const hindsightChanged = useMemo(
    () => !hindsightDraftsEqual(draftHindsight, savedHindsight),
    [draftHindsight, savedHindsight],
  );
  const isDirty = draftMode !== policy.mode || (draftMode === 'hindsight' && hindsightChanged);

  const lastSyncedRef = useRef<{ revision: number; mode: MemoryMode; hindsight: HindsightDraft }>({
    revision: policy.revision,
    mode: policy.mode,
    hindsight: savedHindsight,
  });
  useEffect(() => {
    const prev = lastSyncedRef.current;
    if (
      prev.revision === policy.revision &&
      prev.mode === policy.mode &&
      hindsightDraftsEqual(prev.hindsight, savedHindsight)
    ) {
      return;
    }
    const hadLocalEdits =
      draftMode !== prev.mode ||
      (draftMode === 'hindsight' && !hindsightDraftsEqual(draftHindsight, prev.hindsight));
    lastSyncedRef.current = {
      revision: policy.revision,
      mode: policy.mode,
      hindsight: savedHindsight,
    };
    if (!hadLocalEdits) {
      setDraftMode(policy.mode);
      setDraftHindsight(savedHindsight);
    }
  }, [draftHindsight, draftMode, policy.mode, policy.revision, savedHindsight]);

  const urlValidation = useMemo(
    () => validateHindsightBaseUrl(draftHindsight.baseUrl),
    [draftHindsight.baseUrl],
  );
  const timeoutValidation = useMemo(
    () => parseTimeoutInput(draftHindsight.timeoutMs, t),
    [draftHindsight.timeoutMs, t],
  );
  const reflectTimeoutValidation = useMemo(
    () => parseTimeoutInput(draftHindsight.reflectTimeoutMs, t),
    [draftHindsight.reflectTimeoutMs, t],
  );

  const showUrlError =
    draftMode === 'hindsight' &&
    !urlValidation.ok &&
    (urlTouched || saveAttempted || Boolean(draftHindsight.baseUrl.trim()) || policy.mode === 'hindsight');
  const urlErrorText = !urlValidation.ok ? describeUrlError(urlValidation.code, t) : '';

  const activeBots = useMemo(
    () => policy.bots.filter(bot => !bot.archivedAt),
    [policy.bots],
  );
  const inheritCount = useMemo(
    () => activeBots.filter(bot => bot.overrideMode === null).length,
    [activeBots],
  );

  const effectiveBadge = useMemo(() => {
    if (draftMode === 'off') {
      return {
        dotTone: 'muted' as const,
        pillTone: 'muted' as const,
        label: t('全局默认：已关闭', 'Global default: Off'),
      };
    }
    if (draftMode === 'file') {
      return {
        dotTone: 'live' as const,
        pillTone: 'live' as const,
        label: t('实际生效：文件 Base', 'Effective: File Base'),
      };
    }
    if (!urlValidation.ok) {
      return {
        dotTone: 'attention' as const,
        pillTone: 'attention' as const,
        label: t('需完善 Hindsight 地址', 'Hindsight URL required'),
      };
    }
    return {
      dotTone: 'live' as const,
      pillTone: 'live' as const,
      label:
        draftHindsight.mode === 'read-only'
          ? t('实际生效：Hindsight Base（只读）', 'Effective: Hindsight Base (Read-only)')
          : t('实际生效：Hindsight Base', 'Effective: Hindsight Base'),
    };
  }, [draftHindsight.mode, draftMode, t, urlValidation.ok]);

  const updateHindsightField = <K extends keyof HindsightDraft>(key: K, value: HindsightDraft[K]) => {
    setDraftHindsight(prev => ({ ...prev, [key]: value }));
    if (key === 'baseUrl' || key === 'apiKeyRef') setProbeState(null);
    if (saveError) setSaveError('');
    if (saveSuccess) setSaveSuccess('');
    if (conflictDetected) setConflictDetected(false);
  };

  const handleModeChange = (nextMode: MemoryMode) => {
    const prevMode = draftMode;
    if (prevMode === nextMode) return;
    setDraftMode(nextMode);
    setSaveError('');
    setSaveSuccess('');
    setConflictDetected(false);

    if (getCrossBackendSwitchNotice(prevMode, nextMode)) {
      setSwitchNotice(
        nextMode === 'hindsight'
          ? t('已切换至 Hindsight Base：原本地文件记忆（notes.json）仍会保留在各设备中，两种后端数据相互独立，切换不会自动迁移或删除。', 'Switched to Hindsight Base: existing local file notes (notes.json) remain untouched on each device. Both backends store data independently and never auto-migrate or delete.')
          : t('已切换至文件 Base：原 Hindsight 远端记忆库保持不变，两种后端数据相互独立，切换不会自动迁移或删除。', 'Switched to File Base: existing remote Hindsight banks remain untouched. Both backends store data independently and never auto-migrate or delete.'),
      );
    } else if (nextMode === 'off' || nextMode === policy.mode) {
      setSwitchNotice('');
    }
  };

  const handleDiscard = () => {
    setDraftMode(policy.mode);
    setDraftHindsight(savedHindsight);
    setUrlTouched(false);
    setSaveAttempted(false);
    setSwitchNotice('');
    setSaveError('');
    setSaveSuccess('');
    setConflictDetected(false);
    setProbeState(null);
  };

  const handleRefresh = async (resetDraft: boolean) => {
    if (!onRefresh || refreshing) return;
    setRefreshing(true);
    try {
      const fresh = await onRefresh();
      const freshHindsight = extractHindsightDraft(fresh.hindsight.globalConfig, fresh.hindsight.credentialSlots);
      lastSyncedRef.current = { revision: fresh.revision, mode: fresh.mode, hindsight: freshHindsight };
      if (resetDraft || !isDirty) {
        setDraftMode(fresh.mode);
        setDraftHindsight(freshHindsight);
        setUrlTouched(false);
        setSaveAttempted(false);
        setSwitchNotice('');
        setProbeState(null);
      }
      setConflictDetected(false);
      setSaveError('');
    } catch (err) {
      setSaveError(errorMessage(err, t('刷新记忆策略失败，请稍后重试。', 'Failed to refresh memory policy. Please retry.')));
    } finally {
      setRefreshing(false);
    }
  };

  const handleProbe = async () => {
    if (probing || saving || typeof api.probeHindsightMemory !== 'function') return;
    setUrlTouched(true);
    if (!urlValidation.ok) {
      setProbeState({
        tone: 'attention',
        text: describeUrlError(urlValidation.code, t),
      });
      baseUrlInputRef.current?.focus();
      return;
    }
    setProbing(true);
    setProbeState({
      tone: 'muted',
      text: t('正在探测 Hindsight 端点与鉴权…', 'Testing Hindsight endpoint and authentication…'),
    });
    try {
      const input: HindsightProbeInput = {
        baseUrl: urlValidation.normalized,
        apiKeyRef: draftHindsight.apiKeyRef.trim() || null,
      };
      const res = await api.probeHindsightMemory(input);
      if (res.ok) {
        const latencyPart =
          typeof res.latencyMs === 'number' && Number.isFinite(res.latencyMs)
            ? t(` · 延迟 ${Math.round(res.latencyMs)} ms`, ` · ${Math.round(res.latencyMs)} ms`)
            : '';
        setProbeState({
          tone: 'live',
          text: res.message
            ? `${res.message}${latencyPart}`
            : t(`连接正常${latencyPart}`, `Connection OK${latencyPart}`),
        });
      } else {
        const codePrefix = res.code ? `${res.code}: ` : '';
        setProbeState({
          tone: 'danger',
          text: `${codePrefix}${res.message || t('Hindsight 端点探测未通过', 'Hindsight endpoint probe failed')}`,
        });
      }
    } catch (err) {
      setProbeState({
        tone: 'danger',
        text: errorMessage(err, t('测试连接失败，请核对地址与凭据后重试。', 'Connection test failed. Verify the URL and credential, then retry.')),
      });
    } finally {
      setProbing(false);
    }
  };

  const handleSave = async () => {
    if (saving || !isDirty) return;
    setSaveAttempted(true);
    setSaveError('');
    setSaveSuccess('');
    setConflictDetected(false);

    let hindsightGlobalConfig: Record<string, unknown> | undefined;
    if (draftMode === 'hindsight') {
      setUrlTouched(true);
      if (!urlValidation.ok) {
        setSaveError(describeUrlError(urlValidation.code, t));
        baseUrlInputRef.current?.focus();
        return;
      }
      if (!timeoutValidation.ok) {
        setAdvancedOpen(true);
        setSaveError(timeoutValidation.error);
        return;
      }
      if (!reflectTimeoutValidation.ok) {
        setAdvancedOpen(true);
        setSaveError(reflectTimeoutValidation.error);
        return;
      }

      const rawConfig: Record<string, unknown> = {
        baseUrl: urlValidation.normalized,
        agentUse: draftHindsight.agentUse,
        mode: draftHindsight.mode,
        sharedMemory: draftHindsight.sharedMemory,
      };
      const trimmedApiKeyRef = draftHindsight.apiKeyRef.trim();
      if (trimmedApiKeyRef) rawConfig.apiKeyRef = trimmedApiKeyRef;
      const trimmedProjectId = draftHindsight.projectId.trim();
      if (trimmedProjectId) rawConfig.projectId = trimmedProjectId;
      if (timeoutValidation.value !== undefined) rawConfig.timeoutMs = timeoutValidation.value;
      if (reflectTimeoutValidation.value !== undefined) rawConfig.reflectTimeoutMs = reflectTimeoutValidation.value;

      hindsightGlobalConfig = normalizeHindsightDraft(rawConfig);
    }

    setSaving(true);
    try {
      const payload: PutMemoryPolicyInput = {
        expectedRevision: policy.revision,
        mode: draftMode,
        ...(hindsightGlobalConfig !== undefined ? { hindsightGlobalConfig } : {}),
      };
      const updated = await api.putMemoryPolicy(payload);
      const nextHindsight = extractHindsightDraft(updated.hindsight.globalConfig, updated.hindsight.credentialSlots);
      lastSyncedRef.current = { revision: updated.revision, mode: updated.mode, hindsight: nextHindsight };
      setDraftMode(updated.mode);
      setDraftHindsight(nextHindsight);
      setSaveAttempted(false);
      setSwitchNotice('');
      setSaveSuccess(
        t(`中心全局记忆已保存为「${formatMemoryModeLabel(updated.mode, t)}」`, `Center global memory saved as "${formatMemoryModeLabel(updated.mode, t)}"`),
      );
      onPolicyUpdated(updated);
    } catch (err) {
      if (err instanceof CenterApiError && err.code === 'REVISION_CONFLICT') {
        setConflictDetected(true);
        setSaveError(
          t('配置已被其他端更新，请先刷新最新状态后再保存。', 'Memory policy was updated elsewhere. Reload the latest state before saving.'),
        );
      } else {
        setSaveError(errorMessage(err, t('保存全局记忆配置失败，请检查参数后重试。', 'Failed to save global memory policy. Check parameters and retry.')));
      }
    } finally {
      setSaving(false);
    }
  };

  const timeoutSummaryMs =
    timeoutValidation.ok && timeoutValidation.value !== undefined ? timeoutValidation.value : DEFAULT_TIMEOUT_MS;
  const reflectTimeoutSummaryMs =
    reflectTimeoutValidation.ok && reflectTimeoutValidation.value !== undefined
      ? reflectTimeoutValidation.value
      : DEFAULT_REFLECT_TIMEOUT_MS;

  return (
    <div className="ca-form-stack">
      <div className="ca-toolbar" style={{ marginBottom: 0 }}>
        <button
          type="button"
          className="ca-btn ca-btn-ghost ca-btn-sm"
          onClick={onBack}
        >
          <ArrowLeft size={14} aria-hidden="true" />
          <span>{t('返回能力列表', 'Back to Capabilities')}</span>
        </button>

        {onRefresh && (
          <div className="ca-toolbar-group">
            <button
              type="button"
              className="ca-btn ca-btn-sm"
              disabled={refreshing || saving}
              onClick={() => void handleRefresh(false)}
            >
              <RefreshCw size={13} className={refreshing ? 'ca-spin' : undefined} aria-hidden="true" />
              <span>{t('刷新状态', 'Refresh')}</span>
            </button>
          </div>
        )}
      </div>

      {/* Section 1: Center Global 3-Tier Memory Policy */}
      <section className="ca-section mem-section is-center" aria-labelledby={`${idPrefix}-heading`}>
        <div className="ca-section-head mem-section-head">
          <div className="mem-head-main">
            <div className="mem-title-row">
              <span className={`mem-dot is-${effectiveBadge.dotTone}`} aria-hidden="true" />
              <h3 id={`${idPrefix}-heading`} className="ca-section-title mem-title">
                {t('记忆能力', 'Memory')}
              </h3>
              <span className="ca-pill ca-pill-muted">{t('内置插件', 'Built-in')}</span>
              <span className="ca-pill ca-pill-muted">{t('设备运行', 'On-device')}</span>
            </div>
            <span className="mem-sub">
              {t('所有设置为「跟随中心默认」的 Bot 将实时继承这里的记忆模式与默认参数。', 'All Bots set to follow Center default inherit this memory mode and default parameters automatically.')}
            </span>
          </div>
          <div className="mem-head-actions">
            <span className={`mem-pill is-${effectiveBadge.pillTone}`}>
              {effectiveBadge.label}
            </span>
          </div>
        </div>

        <div className="ca-section-body mem-section-body">
          <div className="mem-field">
            <div className="mem-field-head">
              <span id={`${idPrefix}-seg-label`} className="ca-field-label mem-field-label">
                {t('全局默认记忆模式', 'Global default memory mode')}
              </span>
              <span className="mem-sub ca-num">
                {activeBots.length > 0
                  ? t(`${inheritCount} / ${activeBots.length} 个 Bot 跟随此默认`, `${inheritCount} / ${activeBots.length} Bots follow this default`)
                  : t('暂无活跃 Bot', 'No active Bots')}
              </span>
            </div>

            <MemorySegmentedControl
              value={draftMode}
              onChange={handleModeChange}
              disabled={saving}
              ariaLabel={t('全局默认记忆模式', 'Global default memory mode')}
              idPrefix={`${idPrefix}-seg`}
            />
          </div>

          {switchNotice && (
            <div className="mem-notice is-info" role="status">
              <Info size={16} className="mem-notice-icon" aria-hidden="true" />
              <div className="mem-notice-body">{switchNotice}</div>
              <button
                type="button"
                className="mem-notice-close"
                aria-label={t('关闭提示', 'Dismiss notice')}
                onClick={() => setSwitchNotice('')}
              >
                <X size={14} aria-hidden="true" />
              </button>
            </div>
          )}

          {draftMode === 'off' && (
            <div className="mem-mode-panel">
              <div className="mem-off-caption">
                <ShieldAlert size={16} aria-hidden="true" />
                <div>
                  <strong>{t('全局默认已关闭。', 'Global default is off.')}</strong>{' '}
                  {t('跟随中心的 Bot 将停止读写记忆；已单独覆盖为「文件 Base」或「Hindsight Base」的 Bot 仍保持独立运行。既有的本地 notes.json 与远端 Hindsight 数据均原样保留，不会被清理。', 'Bots following Center stop reading and writing memory, while Bots overridden to File Base or Hindsight Base keep running independently. Existing local notes.json and remote Hindsight data remain untouched.')}
                </div>
              </div>
            </div>
          )}

          {draftMode === 'file' && (
            <div className="mem-mode-panel">
              <div className="mem-file-card">
                <div className="mem-file-head">
                  <div className="mem-file-title">
                    <span className="mem-file-icon" aria-hidden="true">
                      <FileCheck2 size={16} />
                    </span>
                    <span>{t('本地文件记忆（零配置即开即用）', 'Local File Memory (Zero-config ready)')}</span>
                  </div>
                  <span className="mem-pill is-live">{t('立即可用', 'Ready to use')}</span>
                </div>
                <p className="mem-file-desc">
                  {t('每个 Bot 在所在设备拥有独立的本地 JSON 笔记文件，无需部署外部记忆服务，也不需要填写任何连接地址或密钥。', 'Each Bot gets an isolated local JSON notes file on its device—no external memory server, endpoint URL, or API key required.')}
                </p>
                <dl className="mem-file-kv-grid">
                  <div className="mem-file-kv">
                    <dt>{t('存储结构', 'Storage')}</dt>
                    <dd className="mem-mono">{t('notes.json（按 Bot 隔离）', 'notes.json (per Bot)')}</dd>
                  </div>
                  <div className="mem-file-kv">
                    <dt>{t('单 Bot 容量上限', 'Per-Bot capacity')}</dt>
                    <dd>{t('最多 100 条笔记', 'Up to 100 notes')}</dd>
                  </div>
                  <div className="mem-file-kv">
                    <dt>{t('外部依赖', 'External service')}</dt>
                    <dd>{t('无外部服务 · 本地直写', 'None · Local storage')}</dd>
                  </div>
                </dl>
              </div>
            </div>
          )}

          {draftMode === 'hindsight' && (
            <div className="mem-mode-panel mem-hindsight-form">
              <div className="mem-field">
                <div className="mem-field-head">
                  <label className="ca-field-label mem-field-label" htmlFor={`${idPrefix}-hs-url`}>
                    <span>{t('Hindsight 服务地址', 'Hindsight server URL')}</span>
                    <span className="ca-req mem-req">*</span>
                  </label>
                  {!draftHindsight.baseUrl.trim() && (
                    <button
                      type="button"
                      className="ca-btn ca-btn-ghost ca-btn-sm"
                      disabled={saving}
                      onClick={() => updateHindsightField('baseUrl', 'http://localhost:8888')}
                    >
                      {t('填入本地示例', 'Fill localhost example')}
                    </button>
                  )}
                </div>
                <input
                  ref={baseUrlInputRef}
                  id={`${idPrefix}-hs-url`}
                  type="url"
                  className={`ca-input ca-mono mem-input mem-mono${showUrlError ? ' is-invalid' : ''}`}
                  placeholder="http://localhost:8888"
                  autoComplete="off"
                  disabled={saving}
                  aria-invalid={showUrlError || undefined}
                  aria-describedby={showUrlError ? `${idPrefix}-hs-url-err` : `${idPrefix}-hs-url-help`}
                  value={draftHindsight.baseUrl}
                  onChange={e => updateHindsightField('baseUrl', e.target.value)}
                  onBlur={() => setUrlTouched(true)}
                />
                {showUrlError && (
                  <p id={`${idPrefix}-hs-url-err`} className="ca-error-text mem-field-error" role="alert">
                    <AlertTriangle size={13} aria-hidden="true" />
                    <span>{urlErrorText}</span>
                  </p>
                )}
                <p id={`${idPrefix}-hs-url-help`} className="ca-field-help mem-field-help">
                  {t('Hindsight 服务端点地址；远端地址须使用 https://，本机允许 http://localhost:8888。', 'Hindsight service endpoint URL. Remote hosts require https://; loopback allows http://localhost:8888.')}
                </p>
              </div>

              <div className="mem-field">
                <label className="ca-field-label mem-field-label" htmlFor={`${idPrefix}-hs-apikey`}>
                  {t('API 密钥引用', 'API key credential')}
                </label>
                <CredentialField
                  id={`${idPrefix}-hs-apikey`}
                  value={draftHindsight.apiKeyRef}
                  disabled={saving}
                  placeholder={t('例如 hindsight-api-key（留空表示无需鉴权）', 'e.g. hindsight-api-key (leave blank if no auth)')}
                  api={api}
                  onChange={next => updateHindsightField('apiKeyRef', next ?? '')}
                />
                <p className="ca-field-help mem-field-help">
                  {t('引用中心凭据库中已保存密钥的名称；配置仅存引用，不保存密钥明文。', 'References a credential ID stored in Center; only the reference name is saved in config, never the plaintext secret.')}
                </p>
              </div>

              <div className="ca-grid-2 mem-grid-2">
                <div className="mem-field">
                  <label className="ca-field-label mem-field-label" htmlFor={`${idPrefix}-hs-project`}>
                    <span>{t('项目标识', 'Project ID')}</span>
                    <span className="mem-field-key mem-mono">projectId</span>
                  </label>
                  <input
                    id={`${idPrefix}-hs-project`}
                    type="text"
                    className="ca-input ca-mono mem-input mem-mono"
                    maxLength={256}
                    disabled={saving}
                    placeholder={t('如 pibot-workspace（可选）', 'e.g. pibot-workspace (optional)')}
                    value={draftHindsight.projectId}
                    onChange={e => updateHindsightField('projectId', e.target.value)}
                  />
                  <p className="ca-field-help mem-field-help">
                    {t('兼容旧字段 topic；与旧值一致时沿用原记忆库，修改会切换到另一套项目记忆。', 'Compatible with legacy "topic"; keeping the same value reuses existing banks, while changing it switches to a new project bank.')}
                  </p>
                </div>

                <div className="mem-field">
                  <span id={`${idPrefix}-hs-use-label`} className="ca-field-label mem-field-label">
                    {t('记忆用途', 'Memory purpose')}
                  </span>
                  <div className="mem-choice-group" role="radiogroup" aria-labelledby={`${idPrefix}-hs-use-label`}>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={draftHindsight.agentUse === 'coding'}
                      disabled={saving}
                      className={`mem-choice-btn${draftHindsight.agentUse === 'coding' ? ' is-active' : ''}`}
                      onClick={() => updateHindsightField('agentUse', 'coding')}
                    >
                      {t('编程', 'Coding')}
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={draftHindsight.agentUse === 'conversation'}
                      disabled={saving}
                      className={`mem-choice-btn${draftHindsight.agentUse === 'conversation' ? ' is-active' : ''}`}
                      onClick={() => updateHindsightField('agentUse', 'conversation')}
                    >
                      {t('生活对话', 'Conversation')}
                    </button>
                  </div>
                  <p className="ca-field-help mem-field-help">
                    {t('影响记忆库模板与上下文标签，不改写已有内容。', 'Tunes bank templates and context labels without rewriting existing memories.')}
                  </p>
                </div>
              </div>

              <div className="mem-field">
                <span id={`${idPrefix}-hs-mode-label`} className="ca-field-label mem-field-label">
                  {t('读写权限', 'Read / write permissions')}
                </span>
                <div className="mem-choice-group" role="radiogroup" aria-labelledby={`${idPrefix}-hs-mode-label`}>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={draftHindsight.mode === 'read-write'}
                    disabled={saving}
                    className={`mem-choice-btn${draftHindsight.mode === 'read-write' ? ' is-active' : ''}`}
                    onClick={() => updateHindsightField('mode', 'read-write')}
                  >
                    {t('读写（自动留存 + 写入）', 'Read-write (retain + write)')}
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={draftHindsight.mode === 'read-only'}
                    disabled={saving}
                    className={`mem-choice-btn${draftHindsight.mode === 'read-only' ? ' is-active' : ''}`}
                    onClick={() => updateHindsightField('mode', 'read-only')}
                  >
                    {t('只读（仅检索已有记忆）', 'Read-only (recall only)')}
                  </button>
                </div>
              </div>

              <div className="mem-switch-row">
                <div className="mem-switch-text">
                  <span className="ca-field-label mem-field-label">
                    <span>{t('共享笔记库', 'Shared notes bank')}</span>
                    <span className="mem-field-key mem-mono">sharedMemory</span>
                  </span>
                  <span className="ca-field-help mem-field-help">
                    {t('在当前项目下增加显式笔记库，仅存显式写入笔记，不自动保存全量对话。', 'Adds an explicit notes bank under the current project for saved notes only without auto-capturing full conversations.')}
                  </span>
                </div>
                <CaSwitch
                  checked={draftHindsight.sharedMemory}
                  disabled={saving}
                  label={t('启用共享笔记库', 'Enable shared notes bank')}
                  onChange={next => updateHindsightField('sharedMemory', next)}
                />
              </div>

              <div className="mem-adv-disclosure">
                <button
                  type="button"
                  className="mem-adv-trigger"
                  aria-expanded={advancedOpen}
                  onClick={() => setAdvancedOpen(prev => !prev)}
                >
                  <span>{t('高级超时参数', 'Advanced timeouts')}</span>
                  <span className="mem-inline-row">
                    <span className="mem-adv-summary mem-mono">
                      {`${timeoutSummaryMs}ms / ${reflectTimeoutSummaryMs}ms`}
                    </span>
                    <ChevronDown
                      size={15}
                      className={`mem-adv-chev${advancedOpen ? ' is-open' : ''}`}
                      aria-hidden="true"
                    />
                  </span>
                </button>
                {advancedOpen && (
                  <div className="mem-adv-body ca-grid-2 mem-grid-2">
                    <div className="mem-field">
                      <label className="ca-field-label mem-field-label" htmlFor={`${idPrefix}-hs-timeout`}>
                        {t('请求超时（毫秒）', 'Request timeout (ms)')}
                      </label>
                      <input
                        id={`${idPrefix}-hs-timeout`}
                        type="number"
                        min={1}
                        max={MAX_TIMEOUT_MS}
                        step={1}
                        className={`ca-input ca-mono mem-input mem-mono${!timeoutValidation.ok ? ' is-invalid' : ''}`}
                        disabled={saving}
                        placeholder={String(DEFAULT_TIMEOUT_MS)}
                        value={draftHindsight.timeoutMs}
                        onChange={e => updateHindsightField('timeoutMs', e.target.value)}
                      />
                      {!timeoutValidation.ok && (
                        <p className="ca-error-text mem-field-error" role="alert">
                          {timeoutValidation.error}
                        </p>
                      )}
                    </div>
                    <div className="mem-field">
                      <label className="ca-field-label mem-field-label" htmlFor={`${idPrefix}-hs-rtimeout`}>
                        {t('反思超时（毫秒）', 'Reflect timeout (ms)')}
                      </label>
                      <input
                        id={`${idPrefix}-hs-rtimeout`}
                        type="number"
                        min={1}
                        max={MAX_TIMEOUT_MS}
                        step={1}
                        className={`ca-input ca-mono mem-input mem-mono${!reflectTimeoutValidation.ok ? ' is-invalid' : ''}`}
                        disabled={saving}
                        placeholder={String(DEFAULT_REFLECT_TIMEOUT_MS)}
                        value={draftHindsight.reflectTimeoutMs}
                        onChange={e => updateHindsightField('reflectTimeoutMs', e.target.value)}
                      />
                      {!reflectTimeoutValidation.ok && (
                        <p className="ca-error-text mem-field-error" role="alert">
                          {reflectTimeoutValidation.error}
                        </p>
                      )}
                    </div>
                  </div>
                )}
              </div>

              <div className="mem-probe-bar">
                <div className={`mem-probe-result is-${probeState?.tone ?? 'muted'}`} role="status">
                  <span>
                    {probeState?.text ??
                      t('可随时验证 Hindsight 端点与凭据连通性', 'Verify Hindsight endpoint and credential connectivity at any time')}
                  </span>
                </div>
                <button
                  type="button"
                  className="ca-btn ca-btn-sm"
                  disabled={probing || saving || typeof api.probeHindsightMemory !== 'function'}
                  aria-busy={probing}
                  onClick={() => void handleProbe()}
                >
                  {probing ? (
                    <Loader2 size={13} className="mem-spin" aria-hidden="true" />
                  ) : (
                    <ArrowRight size={13} aria-hidden="true" />
                  )}
                  <LabelStack
                    active={probing ? t('探测中…', 'Testing…') : t('测试连接', 'Test connection')}
                    labels={[t('测试连接', 'Test connection'), t('探测中…', 'Testing…')]}
                  />
                </button>
              </div>
            </div>
          )}

          {saveError && (
            <div className="mem-notice is-danger" role="alert">
              <AlertTriangle size={16} className="mem-notice-icon" aria-hidden="true" />
              <div className="mem-notice-body">{saveError}</div>
              {conflictDetected && onRefresh && (
                <button
                  type="button"
                  className="ca-btn ca-btn-sm"
                  disabled={refreshing}
                  onClick={() => void handleRefresh(true)}
                >
                  {t('刷新最新配置', 'Reload latest')}
                </button>
              )}
            </div>
          )}

          {saveSuccess && !saveError && !isDirty && (
            <div className="mem-notice is-live" role="status">
              <CheckCircle2 size={16} className="mem-notice-icon" aria-hidden="true" />
              <div className="mem-notice-body">{saveSuccess}</div>
            </div>
          )}
        </div>

        <div className="mem-savebar">
          <div className={`mem-savebar-status${isDirty ? ' is-dirty' : ''}`}>
            {isDirty ? (
              <>
                <span className="mem-dirty-dot" aria-hidden="true" />
                <span>
                  {inheritCount > 0
                    ? t(`有未保存的全局更改 · ${inheritCount} 个跟随 Bot 将同步`, `Unsaved global changes · ${inheritCount} following Bots will sync`)
                    : t('有未保存的全局更改', 'Unsaved global changes')}
                </span>
              </>
            ) : (
              <span>{t('全局配置已保存并同步', 'Global policy saved and synced')}</span>
            )}
          </div>
          <div className="mem-savebar-actions">
            {isDirty && (
              <button
                type="button"
                className="ca-btn ca-btn-ghost ca-btn-sm"
                disabled={saving}
                onClick={handleDiscard}
              >
                {t('撤销', 'Discard')}
              </button>
            )}
            <button
              type="button"
              className="ca-btn ca-btn-primary ca-btn-sm"
              disabled={!isDirty || saving}
              aria-busy={saving}
              onClick={() => void handleSave()}
            >
              <LabelStack
                active={saving ? t('保存中…', 'Saving…') : t('保存全局配置', 'Save global policy')}
                labels={[t('保存全局配置', 'Save global policy'), t('保存中…', 'Saving…')]}
              />
            </button>
          </div>
        </div>
      </section>

      {/* Section 2: Bot Memory Policy Distribution */}
      <section className="ca-section mem-section is-center" aria-labelledby={`${idPrefix}-bots-heading`}>
        <div className="ca-section-head mem-section-head">
          <div className="mem-head-main">
            <h3 id={`${idPrefix}-bots-heading`} className="ca-section-title mem-title">
              {t('Bot 记忆策略分布', 'Bot Memory Policy Distribution')}
            </h3>
            <span className="mem-sub">
              {t('展示各 Bot 跟随中心默认或独立覆盖后的实际生效档位与同步状态；独立覆盖可在各 Bot 的设置中调整。', 'Overview of each Bot’s effective memory tier and sync status. Per-Bot overrides can be adjusted in each Bot’s settings.')}
            </span>
          </div>
          <div className="mem-head-actions">
            <span className="ca-pill ca-pill-muted ca-num">
              {t(`${activeBots.length} 个 Bot`, `${activeBots.length} Bots`)}
            </span>
          </div>
        </div>

        <div className="mem-dist-list">
          {activeBots.length === 0 ? (
            <div className="ca-empty">
              {t('暂无活跃 Bot', 'No active Bots yet')}
            </div>
          ) : (
            activeBots.map(bot => {
              const isInherited = bot.overrideMode === null;
              const willChangeOnSave = isInherited && draftMode !== policy.mode;
              const statusNorm = (bot.deploymentStatus || '').trim().toLowerCase();
              const deployFailed =
                bot.effectiveMode !== 'off' && (statusNorm === 'failed' || statusNorm === 'error');
              const deployUnavailable =
                bot.effectiveMode !== 'off' && statusNorm === 'unavailable';
              const dotTone =
                bot.effectiveMode === 'off'
                  ? 'muted'
                  : deployFailed
                    ? 'danger'
                    : deployUnavailable
                      ? 'attention'
                      : bot.runtimeApplied
                        ? 'live'
                        : 'attention';
              const effectivePillTone =
                bot.effectiveMode === 'off'
                  ? 'muted'
                  : deployFailed
                    ? 'danger'
                    : deployUnavailable
                      ? 'attention'
                      : 'live';
              const runtimeStatusText = formatBotRuntimeStatus(bot, t);

              return (
                <div key={`${bot.deviceId}::${bot.botId}`} className="mem-dist-row">
                  <div className="mem-dist-row-main">
                    <div className="mem-dist-row-title">
                      <span className={`mem-dot is-${dotTone}`} aria-hidden="true" />
                      <span>{bot.botName || bot.botId}</span>
                      <span className={`mem-pill ${isInherited ? 'is-muted' : 'is-accent'}`}>
                        {isInherited ? t('跟随中心', 'Following center') : t('独立覆盖', 'Overridden')}
                      </span>
                      {bot.hasCustomHindsightOverrides && (
                        <span className="mem-pill is-info">
                          {t('自定义 Hindsight', 'Custom Hindsight')}
                        </span>
                      )}
                    </div>
                    <span className="mem-dist-row-sub">
                      {`${bot.deviceName || bot.deviceId} · ${bot.online ? t('在线', 'Online') : t('离线', 'Offline')} · ${runtimeStatusText}`}
                    </span>
                  </div>
                  <div className="mem-dist-row-trailing">
                    {willChangeOnSave && (
                      <span className="mem-pill is-attention">
                        {t(`保存后 → ${formatMemoryModeLabel(draftMode, t)}`, `After save → ${formatMemoryModeLabel(draftMode, t)}`)}
                      </span>
                    )}
                    <span className={`mem-pill is-${effectivePillTone}`}>
                      {formatMemoryModeLabel(bot.effectiveMode, t)}
                    </span>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </section>
    </div>
  );
}
