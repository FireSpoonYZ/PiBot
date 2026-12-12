// Shared Per-Bot unified 3-tier Memory configuration section.
// Mounted in Mobile CapabilitiesPage, Desktop BotCapabilities, and Center Admin DevicesTab.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw, RotateCcw } from 'lucide-react';
import type { JsonObject } from '../../../center-contract/index.js';
import { Button, IconButton, InlineBanner, Segmented, type SegmentedOption } from '../components/ui';
import { SchemaConfigForm } from '../center-admin/SchemaConfigForm';
import { CenterApiError, createCenterApi, createFetchCenterTransport, errorMessage } from '../center-admin/transport';
import { useNotice } from '../notice';
import { useText } from '../ui';
import {
  formatCrossBackendSwitchMessage,
  formatHindsightBaseUrlError,
  formatMemoryModeLabel,
  getCrossBackendSwitchNotice,
  isMemoryDraftDirty,
  normalizeHindsightDraft,
  readHindsightProjectId,
  resolveEffectiveMemoryMode,
  validateHindsightBaseUrl,
  type MemoryTranslateFn,
} from './memoryHelpers';
import type { BotMemoryApi, BotMemoryOverrideMode, BotMemoryPolicyView, MemoryMode } from './types';
import './memory-ui.css';

export interface BotMemorySectionProps {
  deviceId: string;
  botId: string;
  botName?: string;
  variant?: 'mobile' | 'desktop' | 'center';
  api?: BotMemoryApi;
  onChanged?: () => void;
  onSupportChange?: (supported: boolean) => void;
  onOpenCenterAdmin?: () => void;
}

type Tone = 'muted' | 'live' | 'attention' | 'danger';
type ProbeState = { tone: Tone; text: string };
type DraftBaseline = { revision: number; overrideMode: BotMemoryOverrideMode; overrides: Record<string, unknown> };

const cloneObj = (v: Record<string, unknown> | null | undefined): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? { ...v } : {};

const readStr = (v: unknown): string => (typeof v === 'string' ? v : '');

const errCode = (err: unknown): string =>
  err instanceof CenterApiError
    ? err.code.toUpperCase()
    : err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code.toUpperCase()
      : '';

const errStatus = (err: unknown): number | undefined =>
  err instanceof CenterApiError
    ? err.status
    : err && typeof err === 'object' && typeof (err as { status?: unknown }).status === 'number'
      ? (err as { status: number }).status
      : undefined;

function isUnsupportedError(err: unknown): boolean {
  const status = errStatus(err);
  if (status === 404 || status === 501) return true;
  const code = errCode(err);
  if (code === 'NOT_FOUND' || code === 'NOT_IMPLEMENTED' || code === 'METHOD_NOT_FOUND') return true;
  const msg = errorMessage(err, '').toLowerCase();
  return msg.includes('(501)') || msg.includes('not implemented') || msg.includes('unknown method');
}

const isAuthError = (err: unknown): boolean =>
  errStatus(err) === 401 ||
  ['UNAUTHORIZED', 'CONTROL_UNAUTHORIZED', 'OAUTH_ACCESS_REVOKED', 'OAUTH_REQUIRED'].includes(errCode(err));

const isConflictError = (err: unknown): boolean =>
  errStatus(err) === 409 || errCode(err) === 'REVISION_CONFLICT' || errCode(err) === 'REQUEST_CONFLICT';

function describeRuntime(
  policy: BotMemoryPolicyView | null,
  mode: MemoryMode,
  inheriting: boolean,
  dirty: boolean,
  loading: boolean,
  effectiveBaseUrl: string,
  urlValid: boolean,
  t: MemoryTranslateFn,
): { tone: Tone; title: string; sub: string } {
  if (!policy) {
    return {
      tone: 'muted',
      title: loading ? t('正在读取记忆策略…', 'Loading memory policy…') : t('记忆状态未知', 'Memory status unknown'),
      sub: '',
    };
  }
  if (mode === 'off') {
    return {
      tone: 'muted',
      title: t('本地笔记和 Hindsight 记忆将保留，重新开启后可读取。', 'Local notes and Hindsight data stay available when you turn memory back on.'),
      sub: '',
    };
  }
  if (mode === 'file') {
    if (!policy.fileMemory.available) {
      return { tone: 'attention', title: t('文件 Base 插件未就绪', 'File Base plugin unavailable'), sub: t('内置文件记忆插件尚未在中心激活，请先在中心管理启用。', 'Built-in file-memory plugin is not active in Center yet.') };
    }
    if (policy.fileMemory.error && !dirty) {
      return { tone: 'danger', title: t('文件 Base 应用异常', 'File Base needs attention'), sub: policy.fileMemory.error.message || policy.fileMemory.error.code };
    }
    if (!dirty && !policy.fileMemory.runtimeApplied && policy.fileMemory.deploymentStatus === 'failed') {
      return { tone: 'danger', title: t('文件记忆同步失败', 'File memory sync failed'), sub: '' };
    }
    const hint = dirty ? '' : policy.fileMemory.runtimeApplied ? t('已生效', 'Applied') : t('待设备同步', 'Awaiting device sync');
    return { tone: 'live', title: t('本地 notes.json · 每个 Bot 独立保存，最多 100 条', 'Local notes.json · Up to 100 private notes per Bot'), sub: hint };
  }
  if (!policy.hindsight.available) {
    return { tone: 'attention', title: t('Hindsight 插件未就绪', 'Hindsight plugin unavailable'), sub: t('内置 Hindsight 插件尚未在中心激活，请先在中心管理启用。', 'Built-in Hindsight plugin is not active in Center yet.') };
  }
  if (!urlValid) {
    return {
      tone: 'attention',
      title: t('需完善 Hindsight 地址', 'Hindsight URL required'),
      sub: inheriting
        ? t('请在中心补全服务地址，或为本 Bot 独立填写。', 'Set the URL in Center or override it for this Bot.')
        : t('请填写有效的 Hindsight 服务地址后方可生效。', 'Enter a valid Hindsight service URL before enabling.'),
    };
  }
  if (policy.hindsight.error && !dirty) {
    return { tone: 'danger', title: t('Hindsight Base 应用异常', 'Hindsight Base needs attention'), sub: policy.hindsight.error.message || policy.hindsight.error.code };
  }
  const hint = dirty ? '' : policy.hindsight.runtimeApplied ? t('已生效', 'Applied') : t('待设备同步', 'Awaiting device sync');
  return { tone: 'live', title: effectiveBaseUrl, sub: hint };
}

export function BotMemorySection({
  deviceId,
  botId,
  botName,
  variant = 'mobile',
  api,
  onChanged,
  onSupportChange,
  onOpenCenterAdmin,
}: BotMemorySectionProps) {
  const t = useText();
  const { notify } = useNotice();
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const dirtyRef = useRef(false);
  const tRef = useRef(t);
  tRef.current = t;
  const onSupportChangeRef = useRef(onSupportChange);
  onSupportChangeRef.current = onSupportChange;

  const resolvedApi = useMemo<BotMemoryApi>(
    () => api ?? createCenterApi(createFetchCenterTransport()),
    [api],
  );

  const [policy, setPolicy] = useState<BotMemoryPolicyView | null>(null);
  const [draftBaseline, setDraftBaseline] = useState<DraftBaseline | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [unsupported, setUnsupported] = useState(false);
  const [authRequired, setAuthRequired] = useState(false);

  const [draftOverrideMode, setDraftOverrideMode] = useState<BotMemoryOverrideMode>(null);
  const [draftOverrides, setDraftOverrides] = useState<Record<string, unknown>>({});
  const [switchNotice, setSwitchNotice] = useState('');

  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [saveConfirmation, setSaveConfirmation] = useState('');
  const [conflictDetected, setConflictDetected] = useState(false);
  const [probing, setProbing] = useState(false);
  const [probeState, setProbeState] = useState<ProbeState | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const clearTransient = useCallback(() => {
    setSaveError('');
    setSaveConfirmation('');
    setConflictDetected(false);
    setProbeState(null);
  }, []);

  const applyServerPolicy = useCallback((next: BotMemoryPolicyView, forceReset: boolean) => {
    setPolicy(next);
    setLoadError('');
    setUnsupported(false);
    setAuthRequired(false);
    if (forceReset || !dirtyRef.current) {
      const clean = cloneObj(next.hindsight.overrides);
      setDraftBaseline({ revision: next.revision, overrideMode: next.overrideMode, overrides: clean });
      setDraftOverrideMode(next.overrideMode);
      setDraftOverrides(clean);
      setSaveError('');
      setConflictDetected(false);
    }
  }, []);

  const loadPolicy = useCallback(async (forceReset = false) => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setLoadError('');
    try {
      const next = await resolvedApi.getBotMemoryPolicy(deviceId, botId);
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      onSupportChangeRef.current?.(true);
      applyServerPolicy(next, forceReset);
    } catch (failure) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      if (isUnsupportedError(failure)) {
        try {
          await resolvedApi.getMemoryPolicy();
          if (!mountedRef.current || seq !== loadSeqRef.current) return;
        } catch (probeErr) {
          if (!mountedRef.current || seq !== loadSeqRef.current) return;
          if (isUnsupportedError(probeErr)) {
            setUnsupported(true);
            setPolicy(null);
            setDraftBaseline(null);
            setLoadError('');
            setAuthRequired(false);
            onSupportChangeRef.current?.(false);
            return;
          }
        }
      }
      setUnsupported(false);
      onSupportChangeRef.current?.(true);
      const t = tRef.current;
      if (isAuthError(failure)) {
        setAuthRequired(true);
        setLoadError(t('中心授权已失效，请重新连接或登录后刷新。', 'Center authorization expired. Reconnect or sign in and refresh.'));
      } else {
        setAuthRequired(false);
        setLoadError(errorMessage(failure, t('读取记忆策略失败，请稍后重试。', 'Failed to load memory policy. Please retry.')));
      }
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) setLoading(false);
    }
  }, [applyServerPolicy, botId, deviceId, resolvedApi]);

  useEffect(() => {
    dirtyRef.current = false;
    setPolicy(null);
    setDraftBaseline(null);
    setUnsupported(false);
    setAuthRequired(false);
    setSwitchNotice('');
    clearTransient();
    void loadPolicy(true);
  }, [clearTransient, loadPolicy]);

  const dirty = useMemo(() => {
    if (!draftBaseline) return false;
    return isMemoryDraftDirty(
      { mode: draftBaseline.overrideMode, hindsightConfig: draftBaseline.overrideMode === 'hindsight' ? draftBaseline.overrides : {} },
      { mode: draftOverrideMode, hindsightConfig: draftOverrideMode === 'hindsight' ? draftOverrides : {} },
    );
  }, [draftBaseline, draftOverrideMode, draftOverrides]);
  dirtyRef.current = dirty;

  const globalMode: MemoryMode = policy?.globalMode ?? 'off';
  const inheriting = draftOverrideMode === null;
  const effectiveMode = resolveEffectiveMemoryMode(globalMode, draftOverrideMode);

  const globalHs = useMemo(() => cloneObj(policy?.hindsight.globalConfig), [policy]);
  const globalBaseUrl = readStr(globalHs.baseUrl).trim();
  const globalApiKeyRef = readStr(globalHs.apiKeyRef).trim();
  const globalProjectId = readHindsightProjectId(globalHs);
  const effectiveBaseUrl = !inheriting && readStr(draftOverrides.baseUrl).trim() ? readStr(draftOverrides.baseUrl).trim() : globalBaseUrl;

  const urlValidation = useMemo(() => validateHindsightBaseUrl(effectiveBaseUrl), [effectiveBaseUrl]);
  const globalUrlValidation = useMemo(() => validateHindsightBaseUrl(globalBaseUrl), [globalBaseUrl]);

  const modeOptions = useMemo<readonly SegmentedOption<MemoryMode>[]>(() => [
    { value: 'off', label: formatMemoryModeLabel('off', t) },
    { value: 'file', label: formatMemoryModeLabel('file', t) },
    { value: 'hindsight', label: formatMemoryModeLabel('hindsight', t) },
  ], [t]);

  const handleModeSelect = (nextMode: MemoryMode) => {
    if (!policy || saving || (!inheriting && draftOverrideMode === nextMode)) return;
    const prevEffective = effectiveMode;
    setDraftOverrideMode(nextMode);
    clearTransient();
    if (getCrossBackendSwitchNotice(prevEffective, nextMode)) {
      setSwitchNotice(formatCrossBackendSwitchMessage(prevEffective, nextMode, t));
    } else if (nextMode === 'off') {
      setSwitchNotice('');
    }
  };

  const handleRestoreInherit = () => {
    if (!policy || saving || inheriting) return;
    const prevEffective = effectiveMode;
    setDraftOverrideMode(null);
    if (draftBaseline?.overrideMode === null) setDraftOverrides(cloneObj(draftBaseline.overrides));
    clearTransient();
    setSwitchNotice(getCrossBackendSwitchNotice(prevEffective, globalMode) ? formatCrossBackendSwitchMessage(prevEffective, globalMode, t) : '');
  };

  const handleOverridesChange = useCallback((next: JsonObject) => {
    setDraftOverrides(next as Record<string, unknown>);
    clearTransient();
  }, [clearTransient]);

  const handleDiscard = () => {
    if (!policy || saving) return;
    applyServerPolicy(policy, true);
    setSwitchNotice('');
    clearTransient();
  };

  const handleSave = async () => {
    if (!policy || !draftBaseline || saving || !dirty) return;
    if (effectiveMode === 'hindsight' && !urlValidation.ok) {
      setSaveError(formatHindsightBaseUrlError(urlValidation.code, t));
      return;
    }

    let hindsightOverridesPayload: Record<string, unknown> | undefined;
    if (draftOverrideMode === 'hindsight') {
      const normalized = normalizeHindsightDraft(draftOverrides);
      if (typeof normalized.baseUrl === 'string') {
        const customCheck = validateHindsightBaseUrl(normalized.baseUrl);
        if (!customCheck.ok) {
          setSaveError(formatHindsightBaseUrlError(customCheck.code, t));
          return;
        }
        normalized.baseUrl = customCheck.normalized;
      }
      hindsightOverridesPayload = normalized;
    }

    setSaving(true);
    clearTransient();
    try {
      const updated = await resolvedApi.putBotMemoryPolicy(deviceId, botId, {
        expectedRevision: draftBaseline.revision,
        overrideMode: draftOverrideMode,
        ...(hindsightOverridesPayload !== undefined ? { hindsightOverrides: hindsightOverridesPayload } : {}),
      });
      if (!mountedRef.current) return;
      applyServerPolicy(updated, true);
      const savedText = t('已保存（待设备同步）', 'Saved (awaiting device sync)');
      setSaveConfirmation(savedText);
      notify({ id: 'bot-memory-save', tone: 'success', title: savedText });
      onChanged?.();
    } catch (failure) {
      if (!mountedRef.current) return;
      if (isConflictError(failure)) {
        setConflictDetected(true);
        setSaveError(t('远端记忆配置已更新，本次保存未覆盖。请点击「重新读取」后再确认保存。', 'Remote memory policy changed; nothing was overwritten. Reload latest policy and save again.'));
      } else {
        setSaveError(errorMessage(failure, t('保存记忆设置失败，请检查参数后重试。', 'Failed to save memory settings. Check parameters and retry.')));
      }
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };

  const canProbe =
    !dirty &&
    !saving &&
    !probing &&
    effectiveMode === 'hindsight' &&
    policy?.hindsight.runtimeApplied === true &&
    Boolean(policy?.hindsight.installationId);

  const handleProbe = async () => {
    const installationId = policy?.hindsight.installationId;
    if (!canProbe || !installationId) return;
    setProbing(true);
    setProbeState({ tone: 'muted', text: t('正在通过在线设备验证 Hindsight 连接…', 'Verifying Hindsight connection via online device…') });
    try {
      const res = await resolvedApi.probeBotInstallation(deviceId, botId, installationId);
      if (!mountedRef.current) return;
      const probe = res && typeof res === 'object' && res.probe && typeof res.probe === 'object' ? (res.probe as Record<string, unknown>) : null;
      const status = readStr(probe?.status);
      const detail = readStr(probe?.message) || readStr(probe?.reason);
      if (status === 'verified') {
        const ver = readStr(probe?.version) ? ` (${readStr(probe?.version)})` : '';
        const text = t(`连接验证通过${ver}`, `Connection verified${ver}`);
        setProbeState({ tone: 'live', text });
        notify({ id: 'bot-memory-probe', tone: 'success', title: text });
      } else if (status === 'blocked' || status === 'stale') {
        setProbeState({ tone: 'attention', text: detail || t('设备配置尚未同步到最新，请稍后重试验证连接。', 'Device configuration is not synced yet; retry verification after sync.') });
      } else {
        setProbeState({ tone: 'danger', text: detail || t('Hindsight 连接验证未通过，请检查地址、凭据与设备网络。', 'Hindsight connection verification failed. Check URL, credentials, and device network.') });
      }
    } catch (failure) {
      if (!mountedRef.current) return;
      setProbeState({ tone: 'danger', text: errorMessage(failure, t('连接验证请求失败，请确认设备在线后重试。', 'Connection verification failed. Ensure the device is online and retry.')) });
    } finally {
      if (mountedRef.current) setProbing(false);
    }
  };

  if (unsupported) return null;

  const runtimeSummary = describeRuntime(policy, effectiveMode, inheriting, dirty, loading, effectiveBaseUrl, urlValidation.ok, t);
  const activeBackendError = !policy ? null : effectiveMode === 'file' ? policy.fileMemory.error : effectiveMode === 'hindsight' ? policy.hindsight.error : null;
  const globalModeLabel = formatMemoryModeLabel(globalMode, t);
  const displayBotName = botName?.trim() || t('本 Bot', 'this Bot');
  const applied = effectiveMode === 'file' ? policy?.fileMemory.runtimeApplied : effectiveMode === 'hindsight' && policy?.hindsight.runtimeApplied;
  const syncStatus = !applied && !dirty && !saveError && saveConfirmation ? saveConfirmation : runtimeSummary.sub;

  return (
    <section className={`mem-section mem-bot is-${variant}`} aria-label={t('记忆能力', 'Memory')}>
      <div className="mem-bot-heading">
        <h3 className="mem-title">{t('记忆', 'Memory')}</h3>
        {policy ? <span>{inheriting ? t('跟随中心', 'Follows Center') : t('独立设置', 'Custom')}</span> : null}
        <IconButton label={t('刷新记忆配置', 'Refresh memory policy')} loading={loading} disabled={saving} onClick={() => void loadPolicy(false)}>
          <RefreshCw aria-hidden="true" />
        </IconButton>
      </div>

      <div className="mem-bot-body">
        {policy ? (
          <div className={`mem-seg-wrap${inheriting ? ' is-inherited' : ''}`}>
            <Segmented<MemoryMode> aria-label={t(`${displayBotName} 的记忆模式`, `Memory mode for ${displayBotName}`)} options={modeOptions} value={effectiveMode} disabled={saving || loading} onChange={handleModeSelect} />
          </div>
        ) : null}
        {runtimeSummary.tone === 'attention' || runtimeSummary.tone === 'danger' ? (
          <InlineBanner tone={runtimeSummary.tone} compact title={runtimeSummary.title} detail={runtimeSummary.sub} />
        ) : policy || !loadError ? (
          <div className="mem-bot-status" role="status">
            {runtimeSummary.title}{syncStatus ? ` · ${syncStatus}` : ''}
          </div>
        ) : null}

        {loadError ? (
          <InlineBanner
            tone="danger"
            role="alert"
            compact
            title={loadError}
            actions={
              authRequired && onOpenCenterAdmin
                ? <Button variant="ghost" size="sm" onClick={onOpenCenterAdmin}>{t('前往中心管理', 'Open Center Admin')}</Button>
                : <Button variant="ghost" size="sm" disabled={loading} onClick={() => void loadPolicy(false)}>{t('重试', 'Retry')}</Button>
            }
          />
        ) : null}

        {policy ? (
          <>
            {switchNotice ? <InlineBanner tone="info" compact title={switchNotice} onDismiss={() => setSwitchNotice('')} /> : null}
            {activeBackendError && !dirty && runtimeSummary.tone !== 'danger' ? <InlineBanner tone="attention" compact title={t(`设备同步提示：${activeBackendError.message || activeBackendError.code}`, `Device sync notice: ${activeBackendError.message || activeBackendError.code}`)} /> : null}
            {!inheriting ? (
              <Button className="mem-restore" variant="ghost" size="sm" disabled={saving} leadingIcon={<RotateCcw />} onClick={handleRestoreInherit}>
                {t(`恢复跟随中心 · ${globalModeLabel}`, `Follow Center · ${globalModeLabel}`)}
              </Button>
            ) : null}

            {effectiveMode === 'hindsight' ? (
              <div className="mem-mode-panel">
                {inheriting ? (
                  <div className="mem-readonly-summary">
                    {!globalUrlValidation.ok && !policy.hindsight.available ? (
                      <InlineBanner tone="attention" compact title={t('请在中心补全服务地址，或为本 Bot 独立填写。', 'Set the URL in Center or override it for this Bot.')} />
                    ) : null}
                    <div className="mem-readonly-head">
                      <span>
                        {globalHs.mode === 'read-only' ? t('只读', 'Read-only') : t('读写', 'Read & write')}
                        {' · '}{globalHs.sharedMemory === true ? t('共享笔记库', 'Shared notes') : t('笔记不共享', 'Notes not shared')}
                      </span>
                      <Button variant="ghost" size="sm" disabled={saving} onClick={() => handleModeSelect('hindsight')}>{t('独立覆盖参数', 'Override settings')}</Button>
                    </div>
                    <details className="mem-inherited-settings">
                      <summary>{t('中心连接参数', 'Center connection settings')}</summary>
                      <dl className="mem-readonly-kv">
                        <div className="mem-readonly-row"><dt>{t('服务地址', 'Service URL')}</dt><dd className="mem-mono">{globalBaseUrl || <span className="mem-readonly-missing">{t('未填写', 'Not set')}</span>}</dd></div>
                        <div className="mem-readonly-row"><dt>{t('API 密钥引用', 'API key ref')}</dt><dd className="mem-mono">{globalApiKeyRef || t('不使用密钥', 'No API key')}</dd></div>
                        <div className="mem-readonly-row"><dt>{t('项目标识', 'Project ID')}</dt><dd className="mem-mono">{globalProjectId || t('（默认）', '(Default)')}</dd></div>
                      </dl>
                    </details>
                  </div>
                ) : policy.hindsight.configSchema ? (
                  <div className="mem-schema-wrap">
                    <SchemaConfigForm
                      schema={policy.hindsight.configSchema}
                      uiSchema={policy.hindsight.uiSchema ?? undefined}
                      baseConfig={policy.hindsight.globalConfig as JsonObject}
                      formData={draftOverrides as JsonObject}
                      onChange={handleOverridesChange}
                      api={resolvedApi}
                      disabled={saving}
                      hideRawJson
                    />
                  </div>
                ) : (
                  <InlineBanner tone="attention" compact title={t('Hindsight 配置定义暂不可用，请确认内置插件已在中心启用。', 'Hindsight config schema is unavailable. Ensure the built-in plugin is enabled in Center.')} />
                )}

                <div className="mem-probe-bar">
                  <div className={`mem-probe-result is-${probeState?.tone ?? 'muted'}`} role="status">
                    <span>
                      {probeState?.text ?? (canProbe ? null : t('保存并同步到在线设备后可验证连接', 'Save and sync to an online device to verify connection'))}
                    </span>
                  </div>
                  <div className="mem-probe-actions">
                    <Button variant="secondary" size="sm" disabled={!canProbe} loading={probing} onClick={() => void handleProbe()}>
                      {probing ? t('验证中…', 'Verifying…') : t('验证连接', 'Verify connection')}
                    </Button>
                  </div>
                </div>
              </div>
            ) : null}

            {saveError ? (
              <InlineBanner
                tone="danger"
                role="alert"
                compact
                title={saveError}
                actions={conflictDetected ? <Button variant="ghost" size="sm" disabled={loading} onClick={() => void loadPolicy(true)}>{t('重新读取', 'Reload latest')}</Button> : undefined}
              />
            ) : null}
          </>
        ) : null}
      </div>

      {policy && dirty ? (
        <div className="mem-savebar">
          <div className="mem-savebar-status is-dirty" role="status">
            <span className="mem-dirty-dot" aria-hidden="true" />
            <span>{t('记忆设置未保存', 'Unsaved memory changes')}</span>
          </div>
          <div className="mem-savebar-actions">
            <Button variant="ghost" size="sm" disabled={saving} onClick={handleDiscard}>{t('撤销', 'Discard')}</Button>
            <Button variant="primary" size="sm" disabled={!dirty || saving} loading={saving} onClick={() => void handleSave()}>
              {saving ? t('保存中…', 'Saving…') : t('保存设置', 'Save settings')}
            </Button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
