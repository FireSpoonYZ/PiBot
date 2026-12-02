import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type * as React from 'react';
import {
  AlertTriangle, ArrowLeft, ArrowRight, Brain, CheckCircle2, CircleOff,
  FileCheck2, FileText, Info, Loader2, RefreshCw, ShieldAlert, X,
} from 'lucide-react';
import { Segmented } from '../components/ui';
import type { SegmentedOption } from '../components/ui';
import { LabelStack } from '../layout';
import {
  formatCrossBackendSwitchMessage, formatHindsightBaseUrlError, formatMemoryModeLabel,
  getCrossBackendSwitchNotice, isMemoryDraftDirty, normalizeHindsightDraft, validateHindsightBaseUrl,
} from '../memory/memoryHelpers';
import type { MemoryMode, MemoryPolicyBotSummary, MemoryPolicyView, PutMemoryPolicyInput } from '../memory/types';
import '../memory/memory-ui.css';
import { useText } from '../ui';
import { botKey, newRequestId } from './primitives';
import { SchemaConfigForm } from './SchemaConfigForm';
import { CenterApiError, errorMessage } from './transport';
import type { CenterApi } from './transport';
import type { BotInstallationCheck, JsonObject } from './types';

type TranslateFn = (zh: string, en: string) => string;
type BadgeTone = 'muted' | 'live' | 'attention' | 'danger';

export interface MemoryDetailSectionProps {
  api: CenterApi;
  policy: MemoryPolicyView;
  onBack: () => void;
  onPolicyUpdated: (next: MemoryPolicyView) => void;
  onRefresh?: () => Promise<MemoryPolicyView>;
}

function asJsonObject(raw: unknown): JsonObject {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...(raw as JsonObject) } : {};
}

function formatBotDeploymentStatus(bot: MemoryPolicyBotSummary, t: TranslateFn): string {
  if (bot.effectiveMode === 'off') return t('未启用记忆 · 既有数据保留', 'Memory off · Data preserved');
  switch ((bot.deploymentStatus || '').trim().toLowerCase()) {
    case 'failed': return t('部署失败', 'Deployment failed');
    case 'deployed': return bot.runtimeApplied ? t('运行时已生效', 'Applied in runtime') : t('已部署', 'Deployed');
    case 'stale': return t('等待同步更新', 'Pending sync update');
    case 'not-deployed': return bot.online ? t('待同步部署', 'Pending deployment') : t('上线后自动同步', 'Syncs when online');
    case 'unavailable': return t('内置插件未就绪', 'Built-in plugin unavailable');
    case 'disabled': return t('未启用', 'Disabled');
    default: return bot.runtimeApplied ? t('运行时已生效', 'Applied in runtime') : t('待同步', 'Pending sync');
  }
}

function resolveEffectiveBadge(
  draftMode: MemoryMode,
  policy: MemoryPolicyView,
  urlValid: boolean,
  writeMode: unknown,
  t: TranslateFn,
): { tone: BadgeTone; label: string } {
  if (draftMode === 'off') return { tone: 'muted', label: t('全局默认：已关闭', 'Global default: Off') };
  if (draftMode === 'file') {
    if (!policy.fileMemory.available) {
      return {
        tone: 'attention',
        label: policy.fileMemory.installationId ? t('文件记忆插件未启用', 'File Memory plugin inactive') : t('文件记忆插件不可用', 'File Memory unavailable'),
      };
    }
    return { tone: 'live', label: t('实际生效：文件 Base', 'Effective: File Base') };
  }
  if (!policy.hindsight.available) {
    return {
      tone: 'attention',
      label: policy.hindsight.installationId ? t('Hindsight 插件未启用', 'Hindsight plugin inactive') : t('Hindsight 插件不可用', 'Hindsight unavailable'),
    };
  }
  if (!urlValid) return { tone: 'attention', label: t('需完善 Hindsight 地址', 'Hindsight URL required') };
  return {
    tone: 'live',
    label: writeMode === 'read-only' ? t('实际生效：Hindsight Base（只读）', 'Effective: Hindsight Base (Read-only)') : t('实际生效：Hindsight Base', 'Effective: Hindsight Base'),
  };
}

function formatProbeOutcome(probe: BotInstallationCheck['probe'] | undefined, botLabel: string, t: TranslateFn): { tone: BadgeTone; text: string } {
  if (probe?.status === 'verified') {
    const ver = typeof probe.version === 'string' && probe.version.trim() ? ` · v${probe.version.trim()}` : '';
    return { tone: 'live', text: t(`连接验证通过（${botLabel}${ver}）`, `Connection verified (${botLabel}${ver})`) };
  }
  if (probe?.status === 'blocked') {
    return { tone: 'attention', text: probe.reason || t('配置或部署回执尚未同步完成，请等待同步后重试。', 'Configuration or deployment receipt is not synced yet. Retry after sync.') };
  }
  if (probe?.status === 'stale') {
    return { tone: 'attention', text: probe.message || t('配置版本已变化，请等待最新配置同步后重试。', 'Configuration version changed. Retry after sync.') };
  }
  const failMsg = probe?.status === 'failed' ? probe.message : '';
  return {
    tone: 'danger',
    text: failMsg || t('Hindsight 连接验证未通过，请核对地址、凭据与设备网络后重试。', 'Hindsight connection verification failed. Verify URL, credentials, and device network.'),
  };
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
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const savedHindsightConfig = useMemo(() => asJsonObject(policy.hindsight.globalConfig), [policy.hindsight.globalConfig]);

  // Pin draftBaseRevision to the revision when the draft was initialized, reloaded, or saved.
  const [draftBaseRevision, setDraftBaseRevision] = useState<number>(policy.revision);
  const [draftBaseSnapshot, setDraftBaseSnapshot] = useState<{ mode: MemoryMode; hindsightConfig: JsonObject }>(() => ({
    mode: policy.mode,
    hindsightConfig: asJsonObject(policy.hindsight.globalConfig),
  }));
  const [draftMode, setDraftMode] = useState<MemoryMode>(policy.mode);
  const [draftHindsightConfig, setDraftHindsightConfig] = useState<JsonObject>(() => asJsonObject(policy.hindsight.globalConfig));

  const [switchNotice, setSwitchNotice] = useState('');
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [enablingPlugin, setEnablingPlugin] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [conflictDetected, setConflictDetected] = useState(false);
  const [saveSuccess, setSaveSuccess] = useState('');

  const [selectedProbeBotKey, setSelectedProbeBotKey] = useState('');
  const [probing, setProbing] = useState(false);
  const [probeState, setProbeState] = useState<{ tone: BadgeTone; text: string } | null>(null);

  const isDirty = useMemo(
    () =>
      isMemoryDraftDirty(
        { mode: draftBaseSnapshot.mode, hindsightConfig: draftBaseSnapshot.mode === 'hindsight' ? draftBaseSnapshot.hindsightConfig : {} },
        { mode: draftMode, hindsightConfig: draftMode === 'hindsight' ? draftHindsightConfig : {} },
      ),
    [draftBaseSnapshot, draftHindsightConfig, draftMode],
  );

  const syncDraftFromPolicy = useCallback((next: MemoryPolicyView, clearFeedback = false) => {
    const nextConfig = asJsonObject(next.hindsight.globalConfig);
    setDraftBaseRevision(next.revision);
    setDraftBaseSnapshot({ mode: next.mode, hindsightConfig: nextConfig });
    setDraftMode(next.mode);
    setDraftHindsightConfig(nextConfig);
    if (clearFeedback) {
      setSwitchNotice('');
      setSaveError('');
      setConflictDetected(false);
      setProbeState(null);
    }
  }, []);

  // Only sync background refreshes when the local draft is clean; never silently rebase dirty edits.
  useEffect(() => {
    if (isDirty || policy.revision < draftBaseRevision) return;
    const unchanged =
      draftBaseRevision === policy.revision &&
      draftBaseSnapshot.mode === policy.mode &&
      !isMemoryDraftDirty(
        { mode: draftBaseSnapshot.mode, hindsightConfig: draftBaseSnapshot.hindsightConfig },
        { mode: policy.mode, hindsightConfig: savedHindsightConfig },
      );
    if (unchanged) return;
    syncDraftFromPolicy(policy);
  }, [draftBaseRevision, draftBaseSnapshot, isDirty, policy, savedHindsightConfig, syncDraftFromPolicy]);

  const draftBaseUrl = typeof draftHindsightConfig.baseUrl === 'string' ? draftHindsightConfig.baseUrl : '';
  const urlValidation = useMemo(() => validateHindsightBaseUrl(draftBaseUrl), [draftBaseUrl]);

  const activeBots = useMemo(() => policy.bots.filter(bot => !bot.archivedAt), [policy.bots]);
  const inheritCount = useMemo(() => activeBots.filter(bot => bot.overrideMode === null).length, [activeBots]);
  const probeEligibleBots = useMemo(
    () => activeBots.filter(bot => bot.effectiveMode === 'hindsight' && bot.online && bot.runtimeApplied === true),
    [activeBots],
  );
  const probeTargetBot = useMemo(
    () => probeEligibleBots.find(bot => botKey(bot.deviceId, bot.botId) === selectedProbeBotKey) ?? probeEligibleBots[0] ?? null,
    [probeEligibleBots, selectedProbeBotKey],
  );

  const selectedBackend = useMemo(() => {
    if (draftMode === 'file') {
      return { available: policy.fileMemory.available, installationId: policy.fileMemory.installationId, label: t('本地文件记忆', 'File Memory') };
    }
    if (draftMode === 'hindsight') {
      return { available: policy.hindsight.available, installationId: policy.hindsight.installationId, label: 'Hindsight' };
    }
    return null;
  }, [draftMode, policy.fileMemory, policy.hindsight, t]);

  const effectiveBadge = useMemo(
    () => resolveEffectiveBadge(draftMode, policy, urlValidation.ok, draftHindsightConfig.mode, t),
    [draftHindsightConfig.mode, draftMode, policy, t, urlValidation.ok],
  );

  const modeOptions = useMemo<readonly SegmentedOption<MemoryMode>[]>(() => [
    { value: 'off', label: <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}><CircleOff size={14} aria-hidden="true" /><span>{t('关闭', 'Off')}</span></span> },
    { value: 'file', label: <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}><FileText size={14} aria-hidden="true" /><span>{t('文件 Base', 'File Base')}</span></span> },
    { value: 'hindsight', label: <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}><Brain size={14} aria-hidden="true" /><span>{t('Hindsight Base', 'Hindsight Base')}</span></span> },
  ], [t]);

  const handleModeChange = (nextMode: MemoryMode) => {
    const prevMode = draftMode;
    if (prevMode === nextMode) return;
    setDraftMode(nextMode);
    setSaveError('');
    setSaveSuccess('');
    setConflictDetected(false);
    setProbeState(null);
    if (getCrossBackendSwitchNotice(prevMode, nextMode)) {
      setSwitchNotice(formatCrossBackendSwitchMessage(prevMode, nextMode, t));
    } else if (nextMode === 'off' || nextMode === draftBaseSnapshot.mode) {
      setSwitchNotice('');
    }
  };

  const handleHindsightConfigChange = (next: JsonObject) => {
    setDraftHindsightConfig(next);
    setProbeState(null);
    if (saveError) setSaveError('');
    if (saveSuccess) setSaveSuccess('');
    if (conflictDetected) setConflictDetected(false);
  };

  const handleDiscard = () => {
    syncDraftFromPolicy(policy, true);
    setSaveSuccess('');
  };

  const handleRefresh = async (resetDraft: boolean) => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      const fresh = onRefresh ? await onRefresh() : await api.getMemoryPolicy();
      if (!mountedRef.current) return;
      if (!onRefresh) onPolicyUpdated(fresh);
      if (resetDraft || !isDirty) syncDraftFromPolicy(fresh, true);
    } catch (err) {
      if (mountedRef.current) setSaveError(errorMessage(err, t('刷新记忆策略失败，请稍后重试。', 'Failed to refresh memory policy. Please retry.')));
    } finally {
      if (mountedRef.current) setRefreshing(false);
    }
  };

  const handleEnablePlugin = async (installationId: string) => {
    if (enablingPlugin || saving) return;
    setEnablingPlugin(true);
    setSaveError('');
    setSaveSuccess('');
    try {
      const accepted = await api.enableInstallation(installationId, { requestId: newRequestId() });
      if (accepted?.operationId && typeof api.getOperation === 'function') {
        for (let attempt = 0; attempt < 20; attempt += 1) {
          const op = await api.getOperation(accepted.operationId).catch(() => null);
          if (!mountedRef.current) return;
          if (!op || op.phase === 'applied' || op.phase === 'failed' || op.phase === 'removed') {
            if (op?.phase === 'failed' && op.error?.message) throw new Error(op.error.message);
            break;
          }
          await new Promise(resolve => window.setTimeout(resolve, 350));
        }
      }
      const fresh = onRefresh ? await onRefresh() : await api.getMemoryPolicy();
      if (!mountedRef.current) return;
      onPolicyUpdated(fresh);
      setSaveSuccess(t('已启用内置记忆插件', 'Built-in memory plugin enabled'));
    } catch (err) {
      if (mountedRef.current) setSaveError(errorMessage(err, t('启用插件失败，请检查配置后重试。', 'Failed to enable plugin. Check configuration and retry.')));
    } finally {
      if (mountedRef.current) setEnablingPlugin(false);
    }
  };

  const canProbe = !isDirty && !saving && !probing && Boolean(policy.hindsight.installationId) && Boolean(probeTargetBot);

  const handleProbe = async () => {
    const installationId = policy.hindsight.installationId;
    if (!canProbe || !installationId || !probeTargetBot) return;
    const botLabel = probeTargetBot.botName || probeTargetBot.botId;
    setProbing(true);
    setProbeState({ tone: 'muted', text: t(`正在通过在线 Bot「${botLabel}」验证连接…`, `Verifying connection via online Bot "${botLabel}"…`) });
    try {
      const res = await api.probeBotInstallation(probeTargetBot.deviceId, probeTargetBot.botId, installationId);
      if (mountedRef.current) setProbeState(formatProbeOutcome(res?.probe, botLabel, t));
    } catch (err) {
      if (mountedRef.current) {
        setProbeState({ tone: 'danger', text: errorMessage(err, t('验证连接失败，请确认设备在线并核对配置后重试。', 'Connection verification failed. Confirm the device is online and retry.')) });
      }
    } finally {
      if (mountedRef.current) setProbing(false);
    }
  };

  const handleSave = async () => {
    if (saving || !isDirty) return;
    setSaveError('');
    setSaveSuccess('');
    setConflictDetected(false);

    let hindsightGlobalConfig: Record<string, unknown> | undefined;
    if (draftMode === 'hindsight') {
      if (!urlValidation.ok) {
        setSaveError(formatHindsightBaseUrlError(urlValidation.code, t));
        return;
      }
      hindsightGlobalConfig = normalizeHindsightDraft({ ...draftHindsightConfig, baseUrl: urlValidation.normalized });
    }

    setSaving(true);
    try {
      const payload: PutMemoryPolicyInput = {
        expectedRevision: draftBaseRevision,
        mode: draftMode,
        ...(hindsightGlobalConfig !== undefined ? { hindsightGlobalConfig } : {}),
      };
      const updated = await api.putMemoryPolicy(payload);
      if (!mountedRef.current) return;
      syncDraftFromPolicy(updated, true);
      setSaveSuccess(t(`全局记忆已保存为「${formatMemoryModeLabel(updated.mode, t)}」（待设备同步）`, `Global memory saved as "${formatMemoryModeLabel(updated.mode, t)}" (pending device sync)`));
      onPolicyUpdated(updated);
    } catch (err) {
      if (!mountedRef.current) return;
      if (
        err instanceof CenterApiError &&
        (err.code === 'REVISION_CONFLICT' || err.code === 'REQUEST_CONFLICT' || err.status === 409)
      ) {
        setConflictDetected(true);
        setSaveError(t('配置已被其他端更新，请先重新加载最新配置后再保存。', 'Memory policy was updated elsewhere. Reload the latest policy before saving.'));
      } else {
        setSaveError(errorMessage(err, t('保存全局记忆配置失败，请检查参数后重试。', 'Failed to save global memory policy. Check parameters and retry.')));
      }
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };

  return (
    <div className="ca-form-stack">
      <div className="ca-toolbar" style={{ marginBottom: 0 }}>
        <button type="button" className="ca-btn ca-btn-ghost ca-btn-sm" onClick={onBack}>
          <ArrowLeft size={14} aria-hidden="true" />
          <span>{t('返回能力列表', 'Back to Capabilities')}</span>
        </button>
        <div className="ca-toolbar-group">
          <button type="button" className="ca-btn ca-btn-sm" disabled={refreshing || saving} onClick={() => void handleRefresh(false)}>
            <RefreshCw size={13} className={refreshing ? 'ca-spin' : undefined} aria-hidden="true" />
            <span>{t('刷新状态', 'Refresh')}</span>
          </button>
        </div>
      </div>

      {/* Section 1: Center Global 3-Tier Memory Policy */}
      <section className="ca-section mem-section is-center" aria-labelledby={`${idPrefix}-heading`}>
        <div className="ca-section-head mem-section-head">
          <div className="mem-head-main">
            <div className="mem-title-row">
              <span className={`mem-dot is-${effectiveBadge.tone}`} aria-hidden="true" />
              <h3 id={`${idPrefix}-heading`} className="ca-section-title mem-title">{t('记忆能力', 'Memory')}</h3>
              <span className="ca-pill ca-pill-muted">{t('内置插件', 'Built-in')}</span>
              <span className="ca-pill ca-pill-muted">{t('设备运行', 'On-device')}</span>
            </div>
            <span className="mem-sub">
              {t('所有设置为「跟随中心默认」的 Bot 将实时继承这里的记忆模式与默认参数。', 'All Bots set to follow Center default inherit this memory mode and default parameters automatically.')}
            </span>
          </div>
          <div className="mem-head-actions">
            <span className={`mem-pill is-${effectiveBadge.tone}`}>{effectiveBadge.label}</span>
          </div>
        </div>

        <div className="ca-section-body mem-section-body">
          <div className="ca-field">
            <div className="ca-field-head">
              <span className="ca-field-label">{t('全局默认记忆模式', 'Global default memory mode')}</span>
              <span className="mem-sub ca-num">
                {activeBots.length > 0
                  ? t(`${inheritCount} / ${activeBots.length} 个 Bot 跟随此默认`, `${inheritCount} / ${activeBots.length} Bots follow this default`)
                  : t('暂无活跃 Bot', 'No active Bots')}
              </span>
            </div>
            <Segmented<MemoryMode>
              aria-label={t('全局默认记忆模式', 'Global default memory mode')}
              options={modeOptions}
              value={draftMode}
              disabled={saving}
              onChange={handleModeChange}
            />
          </div>

          {selectedBackend && !selectedBackend.available && (
            <div className="mem-notice is-attention" role="status">
              <AlertTriangle size={16} className="mem-notice-icon" aria-hidden="true" />
              <div className="mem-notice-body">
                {selectedBackend.installationId
                  ? t(`${selectedBackend.label} 内置插件当前未启用，启用后方可保存并生效。`, `The built-in ${selectedBackend.label} plugin is inactive. Enable it before saving.`)
                  : t(`中心未检测到唯一可用的 ${selectedBackend.label} 内置插件实例（可能未安装或存在重复活跃实例）。`, `No unique active built-in ${selectedBackend.label} plugin installation is available on Center.`)}
              </div>
              {selectedBackend.installationId && (
                <button
                  type="button"
                  className="ca-btn ca-btn-sm"
                  disabled={enablingPlugin || saving}
                  aria-busy={enablingPlugin}
                  onClick={() => void handleEnablePlugin(selectedBackend.installationId!)}
                >
                  <LabelStack active={enablingPlugin ? t('启用中…', 'Enabling…') : t('启用插件', 'Enable plugin')} labels={[t('启用插件', 'Enable plugin'), t('启用中…', 'Enabling…')]} />
                </button>
              )}
            </div>
          )}

          {switchNotice && (
            <div className="mem-notice is-info" role="status">
              <Info size={16} className="mem-notice-icon" aria-hidden="true" />
              <div className="mem-notice-body">{switchNotice}</div>
              <button type="button" className="ca-btn ca-btn-ghost ca-btn-sm" aria-label={t('关闭提示', 'Dismiss notice')} onClick={() => setSwitchNotice('')}>
                <X size={14} aria-hidden="true" />
              </button>
            </div>
          )}

          {draftMode === 'off' && (
            <div className="mem-off-caption">
              <ShieldAlert size={16} aria-hidden="true" />
              <div>
                <strong>{t('全局默认已关闭。', 'Global default is off.')}</strong>{' '}
                {t('跟随中心的 Bot 将停止读写记忆；已单独覆盖为「文件 Base」或「Hindsight Base」的 Bot 仍保持独立运行。既有的本地 notes.json 与远端 Hindsight 数据均原样保留，不会被清理。', 'Bots following Center stop reading and writing memory, while Bots overridden to File Base or Hindsight Base keep running independently. Existing local notes.json and remote Hindsight data remain untouched.')}
              </div>
            </div>
          )}

          {draftMode === 'file' && (
            <div className="mem-file-card">
              <div className="mem-file-head">
                <div className="mem-file-title">
                  <span className="mem-file-icon" aria-hidden="true"><FileCheck2 size={16} /></span>
                  <span>{t('本地文件记忆（零配置即开即用）', 'Local File Memory (Zero-config ready)')}</span>
                </div>
                <span className={`mem-pill is-${policy.fileMemory.available ? 'live' : 'attention'}`}>
                  {policy.fileMemory.available
                    ? t('立即可用', 'Ready to use')
                    : policy.fileMemory.installationId ? t('插件未启用', 'Plugin inactive') : t('插件未就绪', 'Plugin unavailable')}
                </span>
              </div>
              <p className="mem-file-desc">
                {t('每个 Bot 在所在设备拥有独立的本地 JSON 笔记文件，无需部署外部记忆服务，也不需要填写任何连接地址或密钥。', 'Each Bot gets an isolated local JSON notes file on its device—no external memory server, endpoint URL, or API key required.')}
              </p>
              <dl className="mem-file-kv-grid">
                <div className="mem-file-kv"><dt>{t('存储结构', 'Storage')}</dt><dd className="ca-mono">{t('notes.json（按 Bot 隔离）', 'notes.json (per Bot)')}</dd></div>
                <div className="mem-file-kv"><dt>{t('单 Bot 容量上限', 'Per-Bot capacity')}</dt><dd>{t('最多 100 条笔记', 'Up to 100 notes')}</dd></div>
                <div className="mem-file-kv"><dt>{t('外部依赖', 'External service')}</dt><dd>{t('无外部服务 · 本地直写', 'None · Local storage')}</dd></div>
              </dl>
            </div>
          )}

          {draftMode === 'hindsight' && (
            <div className="ca-form-stack">
              {policy.hindsight.configSchema !== null ? (
                <SchemaConfigForm
                  schema={policy.hindsight.configSchema}
                  uiSchema={policy.hindsight.uiSchema ?? undefined}
                  formData={draftHindsightConfig}
                  onChange={handleHindsightConfigChange}
                  api={api}
                  disabled={saving}
                  hideRawJson
                  onSubmit={() => void handleSave()}
                />
              ) : (
                <div className="ca-empty-hint">
                  {t('未读取到 Hindsight 配置 Schema，请先确认内置 Hindsight 插件已安装并启用。', 'Hindsight configuration schema is unavailable. Ensure the built-in Hindsight plugin is installed and enabled.')}
                </div>
              )}

              <div className="mem-probe-bar">
                <div className={`mem-probe-result is-${probeState?.tone ?? 'muted'}`} role="status">
                  <span>
                    {probeState?.text ??
                      (canProbe && probeTargetBot
                        ? t(`将通过在线 Bot「${probeTargetBot.botName || probeTargetBot.botId}」验证 Hindsight 连接`, `Verify Hindsight connectivity via online Bot "${probeTargetBot.botName || probeTargetBot.botId}"`)
                        : t('保存并同步到在线 Bot 后可验证连接', 'Save and sync to an online Bot before verifying connection'))}
                  </span>
                </div>
                <div className="ca-inline-row">
                  {probeEligibleBots.length > 1 && probeTargetBot && (
                    <select
                      aria-label={t('选择验证连接的 Bot', 'Select Bot for connection check')}
                      className="ca-select ca-probe-select"
                      disabled={probing || saving || isDirty}
                      value={botKey(probeTargetBot.deviceId, probeTargetBot.botId)}
                      onChange={e => { setSelectedProbeBotKey(e.target.value); setProbeState(null); }}
                    >
                      {probeEligibleBots.map(bot => (
                        <option key={botKey(bot.deviceId, bot.botId)} value={botKey(bot.deviceId, bot.botId)}>
                          {`${bot.deviceName || bot.deviceId} / ${bot.botName || bot.botId}`}
                        </option>
                      ))}
                    </select>
                  )}
                  <button type="button" className="ca-btn ca-btn-sm" disabled={!canProbe} aria-busy={probing} onClick={() => void handleProbe()}>
                    {probing ? <Loader2 size={13} className="ca-spin" aria-hidden="true" /> : <ArrowRight size={13} aria-hidden="true" />}
                    <LabelStack active={probing ? t('验证中…', 'Verifying…') : t('验证连接', 'Verify connection')} labels={[t('验证连接', 'Verify connection'), t('验证中…', 'Verifying…')]} />
                  </button>
                </div>
              </div>
            </div>
          )}

          {saveError && (
            <div className="mem-notice is-danger" role="alert">
              <AlertTriangle size={16} className="mem-notice-icon" aria-hidden="true" />
              <div className="mem-notice-body">{saveError}</div>
              {conflictDetected && (
                <button type="button" className="ca-btn ca-btn-sm" disabled={refreshing} onClick={() => void handleRefresh(true)}>
                  {t('重新加载最新配置', 'Reload latest')}
                </button>
              )}
            </div>
          )}

          {saveSuccess && !saveError && (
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
              <span>{t('已保存（待设备同步）', 'Saved (pending device sync)')}</span>
            )}
          </div>
          <div className="mem-savebar-actions">
            {isDirty && (
              <button type="button" className="ca-btn ca-btn-ghost ca-btn-sm" disabled={saving} onClick={handleDiscard}>
                {t('撤销', 'Discard')}
              </button>
            )}
            <button type="button" className="ca-btn ca-btn-primary ca-btn-sm" disabled={!isDirty || saving} aria-busy={saving} onClick={() => void handleSave()}>
              <LabelStack active={saving ? t('保存中…', 'Saving…') : t('保存全局配置', 'Save global policy')} labels={[t('保存全局配置', 'Save global policy'), t('保存中…', 'Saving…')]} />
            </button>
          </div>
        </div>
      </section>

      {/* Section 2: Bot Memory Policy Distribution */}
      <section className="ca-section mem-section is-center" aria-labelledby={`${idPrefix}-bots-heading`}>
        <div className="ca-section-head mem-section-head">
          <div className="mem-head-main">
            <h3 id={`${idPrefix}-bots-heading`} className="ca-section-title mem-title">{t('Bot 记忆策略分布', 'Bot Memory Policy Distribution')}</h3>
            <span className="mem-sub">
              {t('展示各 Bot 跟随中心默认或独立覆盖后的实际生效档位与同步状态；独立覆盖可在各 Bot 的设置中调整。', 'Overview of each Bot’s effective memory tier and sync status. Per-Bot overrides can be adjusted in each Bot’s settings.')}
            </span>
          </div>
          <div className="mem-head-actions">
            <span className="ca-pill ca-pill-muted ca-num">{t(`${activeBots.length} 个 Bot`, `${activeBots.length} Bots`)}</span>
          </div>
        </div>

        <div className="mem-dist-list">
          {activeBots.length === 0 ? (
            <div className="ca-empty">{t('暂无活跃 Bot', 'No active Bots yet')}</div>
          ) : (
            activeBots.map(bot => {
              const isInherited = bot.overrideMode === null;
              const willChangeOnSave = isInherited && draftMode !== policy.mode;
              const statusNorm = (bot.deploymentStatus || '').trim().toLowerCase();
              const deployFailed = bot.effectiveMode !== 'off' && statusNorm === 'failed';
              const deployUnavailable = bot.effectiveMode !== 'off' && (statusNorm === 'unavailable' || statusNorm === 'disabled');
              const dotTone: BadgeTone = bot.effectiveMode === 'off' ? 'muted' : deployFailed ? 'danger' : deployUnavailable || !bot.runtimeApplied ? 'attention' : 'live';
              const pillTone: BadgeTone = bot.effectiveMode === 'off' ? 'muted' : deployFailed ? 'danger' : deployUnavailable ? 'attention' : 'live';
              const runtimeStatusText = formatBotDeploymentStatus(bot, t);

              return (
                <div key={botKey(bot.deviceId, bot.botId)} className="mem-dist-row">
                  <div className="mem-dist-row-main">
                    <div className="mem-dist-row-title">
                      <span className={`mem-dot is-${dotTone}`} aria-hidden="true" />
                      <span>{bot.botName || bot.botId}</span>
                      <span className={`mem-pill ${isInherited ? 'is-muted' : 'is-accent'}`}>
                        {isInherited ? t('跟随中心', 'Following center') : t('独立覆盖', 'Overridden')}
                      </span>
                      {bot.hasCustomHindsightOverrides && (
                        <span className="mem-pill is-info">{t('自定义 Hindsight', 'Custom Hindsight')}</span>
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
                    <span className={`mem-pill is-${pillTone}`}>{formatMemoryModeLabel(bot.effectiveMode, t)}</span>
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
