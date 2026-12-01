// Shared Per-Bot unified 3-tier Memory configuration section.
// Mounted in both mobile CapabilitiesPage.tsx and desktop BotCapabilities.tsx.
// Mirrors GoogleCapabilitySection's broker pattern and matches the approved 3-tier memory prototype.
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  ChevronDown,
  FileText,
  Info,
  Link2,
  Loader2,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  TriangleAlert,
  X,
} from 'lucide-react';
import type { CredentialInfo } from '../../../center-contract/index.js';
import type { DesktopIdentity, DesktopPanelApi } from '../../../desktop/web/src/types';
import { centerAdminRequest, errorCodeOf, isCenterAuthOrBindError } from '../bot-settings/centerAdminBroker';
import { InlineBanner, Switch } from '../components/ui';
import { SmoothExpand } from '../layout';
import { useNotice } from '../notice';
import { errorText, useText } from '../ui';
import { createMemoryClient, type MemoryRequestMethod } from './memoryClient';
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
} from './memoryHelpers';
import { MemorySegmentedControl } from './MemorySegmentedControl';
import type {
  BotMemoryOverrideMode,
  BotMemoryPolicyView,
  HindsightAgentUse,
  HindsightWriteMode,
  MemoryMode,
} from './types';
import './memory-ui.css';

export interface BotMemorySectionProps {
  api: DesktopPanelApi;
  identity: DesktopIdentity;
  deviceId: string;
  botId: string;
  botName?: string;
  variant?: 'mobile' | 'desktop';
  onChanged?: () => void;
  onOpenCenterAdmin?: () => void;
}

type ProbeBannerState = {
  tone: 'muted' | 'live' | 'attention' | 'danger';
  text: string;
};

type CredentialLookupState = 'empty' | 'loading' | 'configured' | 'unset' | 'missing';

const CREDENTIAL_LOOKUP_DEBOUNCE_MS = 350;
const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_REFLECT_TIMEOUT_MS = 30000;
const MAX_TIMEOUT_MS = 120000;

function cloneRecord(value: Record<string, unknown> | null | undefined): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return { ...value };
}

function readString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function readOptionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function readAgentUse(value: unknown): HindsightAgentUse | undefined {
  return value === 'coding' || value === 'conversation' ? value : undefined;
}

function readWriteMode(value: unknown): HindsightWriteMode | undefined {
  return value === 'read-write' || value === 'read-only' ? value : undefined;
}

function isUnavailableError(failure: unknown): boolean {
  const code = errorCodeOf(failure).toUpperCase();
  const status =
    failure && typeof failure === 'object' && 'status' in failure && typeof (failure as { status?: unknown }).status === 'number'
      ? (failure as { status: number }).status
      : undefined;
  const msg = errorText(failure).toLowerCase();
  return (
    code === 'NOT_FOUND' ||
    code === 'UNAVAILABLE' ||
    code === 'METHOD_NOT_FOUND' ||
    status === 404 ||
    status === 501 ||
    msg.includes('not implemented') ||
    msg.includes('unknown method')
  );
}

function isConflictError(failure: unknown): boolean {
  const code = errorCodeOf(failure).toUpperCase();
  const status =
    failure && typeof failure === 'object' && 'status' in failure && typeof (failure as { status?: unknown }).status === 'number'
      ? (failure as { status: number }).status
      : undefined;
  return code === 'REVISION_CONFLICT' || code === 'REQUEST_CONFLICT' || status === 409;
}

export function BotMemorySection({
  api,
  identity,
  deviceId,
  botId,
  botName,
  variant = 'mobile',
  onChanged,
  onOpenCenterAdmin,
}: BotMemorySectionProps) {
  const t = useText();
  const { notify } = useNotice();
  const idPrefix = useId();
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const urlInputRef = useRef<HTMLInputElement | null>(null);

  const client = useMemo(
    () =>
      createMemoryClient(<T,>(method: MemoryRequestMethod, path: string, body?: unknown) =>
        centerAdminRequest<T>(api, identity, {
          method,
          path,
          ...(body !== undefined ? { body } : {}),
        }),
      ),
    [api, identity],
  );

  const [policy, setPolicy] = useState<BotMemoryPolicyView | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [unavailable, setUnavailable] = useState(false);
  const [authRequired, setAuthRequired] = useState(false);

  // Editable draft state
  const [draftOverrideMode, setDraftOverrideMode] = useState<BotMemoryOverrideMode>(null);
  const [draftOverrides, setDraftOverrides] = useState<Record<string, unknown>>({});
  const [switchNotice, setSwitchNotice] = useState('');
  const [advOpen, setAdvOpen] = useState(false);
  const [statusPulse, setStatusPulse] = useState(false);

  // Save & probe state
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [conflictDetected, setConflictDetected] = useState(false);
  const [probing, setProbing] = useState(false);
  const [probeState, setProbeState] = useState<ProbeBannerState | null>(null);

  // Safe credential slot state (secret is cleared immediately after save and never written to overrides)
  const [credStatus, setCredStatus] = useState<CredentialLookupState>('empty');
  const [credRevision, setCredRevision] = useState<number | null>(null);
  const [credSecret, setCredSecret] = useState('');
  const [credSaving, setCredSaving] = useState(false);
  const [credError, setCredError] = useState('');

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const applyServerPolicy = useCallback((next: BotMemoryPolicyView) => {
    setPolicy(next);
    setDraftOverrideMode(next.overrideMode);
    setDraftOverrides(cloneRecord(next.hindsight.overrides));
    setSaveError('');
    setConflictDetected(false);
    setLoadError('');
    setUnavailable(false);
    setAuthRequired(false);
  }, []);

  const loadPolicy = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setLoadError('');
    try {
      const next = await client.getBotMemoryPolicy(deviceId, botId);
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      applyServerPolicy(next);
    } catch (failure) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      const auth = isCenterAuthOrBindError(failure);
      if (auth.unauthorized || auth.oauthRevoked) {
        setAuthRequired(true);
        setLoadError(t('中心授权已失效，请重新连接或登录后刷新。', 'Center authorization expired. Reconnect or sign in and refresh.'));
      } else if (isUnavailableError(failure)) {
        setUnavailable(true);
        setLoadError(t('当前 Center 版本尚未支持统一记忆策略接口，请升级 Center 后使用。', 'This Center version does not support the unified memory policy API yet. Upgrade Center to enable it.'));
      } else {
        setLoadError(errorText(failure));
      }
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, [applyServerPolicy, botId, client, deviceId, t]);

  useEffect(() => {
    setSwitchNotice('');
    setProbeState(null);
    setSaveError('');
    setConflictDetected(false);
    setCredSecret('');
    setCredError('');
    void loadPolicy();
  }, [loadPolicy]);

  const globalMode: MemoryMode = policy?.globalMode ?? 'off';
  const inheriting = draftOverrideMode === null;
  const effectiveMode = resolveEffectiveMemoryMode(globalMode, draftOverrideMode);

  const globalHs = useMemo(() => cloneRecord(policy?.hindsight.globalConfig), [policy]);
  const globalBaseUrl = readString(globalHs.baseUrl).trim();
  const globalApiKeyRef = readString(globalHs.apiKeyRef).trim();
  const globalProjectId = readHindsightProjectId(globalHs);
  const globalAgentUse: HindsightAgentUse = readAgentUse(globalHs.agentUse) ?? 'coding';
  const globalWriteMode: HindsightWriteMode = readWriteMode(globalHs.mode) ?? 'read-write';
  const globalSharedMemory = Boolean(globalHs.sharedMemory);
  const globalTimeoutMs = readOptionalNumber(globalHs.timeoutMs);
  const globalReflectTimeoutMs = readOptionalNumber(globalHs.reflectTimeoutMs);

  const overrideBaseUrl = readString(draftOverrides.baseUrl);
  const overrideApiKeyRef = readString(draftOverrides.apiKeyRef);
  const overrideProjectId = readString(draftOverrides.projectId) || readString(draftOverrides.topic);
  const effectiveBaseUrl = inheriting ? globalBaseUrl : (overrideBaseUrl.trim() || globalBaseUrl);
  const effectiveApiKeyRef = inheriting ? globalApiKeyRef : (overrideApiKeyRef.trim() || globalApiKeyRef);
  const effectiveAgentUse: HindsightAgentUse = inheriting
    ? globalAgentUse
    : (readAgentUse(draftOverrides.agentUse) ?? globalAgentUse);
  const effectiveWriteMode: HindsightWriteMode = inheriting
    ? globalWriteMode
    : (readWriteMode(draftOverrides.mode) ?? globalWriteMode);
  const effectiveSharedMemory: boolean = inheriting
    ? globalSharedMemory
    : (typeof draftOverrides.sharedMemory === 'boolean' ? draftOverrides.sharedMemory : globalSharedMemory);
  const effectiveTimeoutMs = inheriting
    ? (globalTimeoutMs ?? DEFAULT_TIMEOUT_MS)
    : (readOptionalNumber(draftOverrides.timeoutMs) ?? globalTimeoutMs ?? DEFAULT_TIMEOUT_MS);
  const effectiveReflectTimeoutMs = inheriting
    ? (globalReflectTimeoutMs ?? DEFAULT_REFLECT_TIMEOUT_MS)
    : (readOptionalNumber(draftOverrides.reflectTimeoutMs) ?? globalReflectTimeoutMs ?? DEFAULT_REFLECT_TIMEOUT_MS);

  const urlValidation = useMemo(() => validateHindsightBaseUrl(effectiveBaseUrl), [effectiveBaseUrl]);
  const globalUrlValidation = useMemo(() => validateHindsightBaseUrl(globalBaseUrl), [globalBaseUrl]);

  // Debounced lookup of credential slot configured status when editing Hindsight overrides
  const trimmedApiKeyRef = overrideApiKeyRef.trim();
  const activeCredLookupId = effectiveMode === 'hindsight' && !inheriting ? (trimmedApiKeyRef || globalApiKeyRef) : '';

  useEffect(() => {
    let active = true;
    setCredSecret('');
    setCredRevision(null);
    setCredError('');

    if (!activeCredLookupId) {
      setCredStatus('empty');
      return;
    }

    setCredStatus('loading');
    const timer = window.setTimeout(() => {
      centerAdminRequest<CredentialInfo>(api, identity, {
        method: 'GET',
        path: `/api/credentials/${encodeURIComponent(activeCredLookupId)}`,
      })
        .then(info => {
          if (!active) return;
          setCredRevision(typeof info.revision === 'number' ? info.revision : null);
          setCredStatus(info.configured ? 'configured' : 'unset');
        })
        .catch(() => {
          if (!active) return;
          setCredStatus('missing');
        });
    }, CREDENTIAL_LOOKUP_DEBOUNCE_MS);

    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [activeCredLookupId, api, identity]);

  const dirty = useMemo(() => {
    if (!policy) return false;
    return isMemoryDraftDirty(
      {
        mode: policy.overrideMode,
        hindsightConfig: policy.overrideMode === 'hindsight' ? policy.hindsight.overrides : {},
      },
      {
        mode: draftOverrideMode,
        hindsightConfig: draftOverrideMode === 'hindsight' ? draftOverrides : {},
      },
    );
  }, [draftOverrideMode, draftOverrides, policy]);

  const pulseStatusBar = () => {
    setStatusPulse(false);
    if (typeof window !== 'undefined') {
      window.requestAnimationFrame(() => {
        if (mountedRef.current) setStatusPulse(true);
      });
    }
  };

  const handleModeSelect = (nextMode: MemoryMode) => {
    if (!policy || saving) return;
    if (!inheriting && draftOverrideMode === nextMode) return;

    const prevEffective = effectiveMode;
    setDraftOverrideMode(nextMode);
    setSaveError('');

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
    // Keep saved custom overrides baseline clean so returning to inherit after no saved overrides isn't spuriously dirty
    if (policy.overrideMode === null) {
      setDraftOverrides(cloneRecord(policy.hindsight.overrides));
    }
    setSaveError('');
    if (getCrossBackendSwitchNotice(prevEffective, globalMode)) {
      setSwitchNotice(formatCrossBackendSwitchMessage(prevEffective, globalMode, t));
    } else {
      setSwitchNotice('');
    }
    pulseStatusBar();
  };

  const handlePromoteHindsightOverride = () => {
    if (!policy || saving) return;
    setDraftOverrideMode('hindsight');
    setSaveError('');
    if (typeof window !== 'undefined') {
      window.requestAnimationFrame(() => {
        urlInputRef.current?.focus();
      });
    }
  };

  const updateOverrideField = (key: string, value: unknown) => {
    setDraftOverrides(prev => {
      const next = { ...prev };
      if (value === undefined || value === '') {
        delete next[key];
      } else {
        next[key] = value;
      }
      if (key === 'projectId') {
        delete next.topic;
      }
      return next;
    });
    if (saveError) setSaveError('');
  };

  const handleSaveCredentialSecret = async () => {
    const targetCredId = trimmedApiKeyRef;
    if (!targetCredId || !credSecret || credSaving || saving) return;
    setCredSaving(true);
    setCredError('');
    try {
      const info = await centerAdminRequest<CredentialInfo>(api, identity, {
        method: 'PUT',
        path: `/api/credentials/${encodeURIComponent(targetCredId)}`,
        body: { value: credSecret, expectedRevision: credRevision },
      });
      if (!mountedRef.current) return;
      setCredRevision(typeof info.revision === 'number' ? info.revision : null);
      setCredSecret('');
      setCredStatus(info.configured ? 'configured' : 'unset');
      notify({ id: 'bot-memory-cred', tone: 'success', title: t(`凭据槽「${targetCredId}」密钥已保存`, `Secret saved for credential "${targetCredId}"`) });
    } catch (failure) {
      if (!mountedRef.current) return;
      setCredError(t(`保存密钥失败：${errorText(failure)}`, `Failed to save secret: ${errorText(failure)}`));
    } finally {
      if (mountedRef.current) setCredSaving(false);
    }
  };

  const handleProbe = async () => {
    if (probing || saving) return;
    const validation = validateHindsightBaseUrl(effectiveBaseUrl);
    if (!validation.ok) {
      setProbeState({ tone: 'attention', text: formatHindsightBaseUrlError(validation.code, t) });
      urlInputRef.current?.focus();
      return;
    }

    setProbing(true);
    setProbeState({ tone: 'muted', text: t('正在探测 Hindsight 服务连通性与鉴权…', 'Probing Hindsight endpoint and credentials…') });
    try {
      const res = await client.probeHindsight({
        baseUrl: validation.normalized,
        apiKeyRef: effectiveApiKeyRef || null,
        deviceId,
        botId,
      });
      if (!mountedRef.current) return;
      if (res.ok) {
        const latencyPart = typeof res.latencyMs === 'number' ? ` · ${res.latencyMs} ms` : '';
        const text = res.message ? `${res.message}${latencyPart}` : t(`连接正常${latencyPart}`, `Connection succeeded${latencyPart}`);
        setProbeState({ tone: 'live', text });
        notify({ id: 'bot-memory-probe', tone: 'success', title: t(`Hindsight 连接正常${latencyPart}`, `Hindsight reachable${latencyPart}`) });
      } else {
        const text = res.message || t('Hindsight 连接探测未通过', 'Hindsight connection probe failed');
        setProbeState({ tone: 'danger', text });
      }
    } catch (failure) {
      if (!mountedRef.current) return;
      setProbeState({ tone: 'danger', text: errorText(failure) });
    } finally {
      if (mountedRef.current) setProbing(false);
    }
  };

  const handleDiscard = () => {
    if (!policy || saving) return;
    setDraftOverrideMode(policy.overrideMode);
    setDraftOverrides(cloneRecord(policy.hindsight.overrides));
    setSwitchNotice('');
    setSaveError('');
    setConflictDetected(false);
    setProbeState(null);
  };

  const handleSave = async () => {
    if (!policy || saving || !dirty) return;
    if (effectiveMode === 'hindsight') {
      if (!urlValidation.ok) {
        const msg = formatHindsightBaseUrlError(urlValidation.code, t);
        setSaveError(msg);
        if (!inheriting) {
          urlInputRef.current?.focus();
        }
        return;
      }
    }

    let hindsightOverridesPayload: Record<string, unknown> | undefined;
    if (draftOverrideMode === 'hindsight') {
      const normalizedOverrides = normalizeHindsightDraft(draftOverrides);
      if (typeof normalizedOverrides.baseUrl === 'string') {
        const customCheck = validateHindsightBaseUrl(normalizedOverrides.baseUrl);
        if (!customCheck.ok) {
          setSaveError(formatHindsightBaseUrlError(customCheck.code, t));
          urlInputRef.current?.focus();
          return;
        }
        normalizedOverrides.baseUrl = customCheck.normalized;
      }
      hindsightOverridesPayload = normalizedOverrides;
    }

    setSaving(true);
    setSaveError('');
    setConflictDetected(false);
    try {
      const updated = await client.putBotMemoryPolicy(deviceId, botId, {
        expectedRevision: policy.revision,
        overrideMode: draftOverrideMode,
        ...(hindsightOverridesPayload !== undefined ? { hindsightOverrides: hindsightOverridesPayload } : {}),
      });
      if (!mountedRef.current) return;
      applyServerPolicy(updated);
      pulseStatusBar();
      const modeLabel = formatMemoryModeLabel(updated.effectiveMode, t);
      notify({
        id: 'bot-memory-save',
        tone: 'success',
        title: updated.overrideMode === null
          ? t(`已恢复跟随中心默认（${modeLabel}）`, `Restored Center default (${modeLabel})`)
          : t(`本 Bot 记忆已保存为「${modeLabel}」`, `Bot memory saved as ${modeLabel}`),
      });
      onChanged?.();
    } catch (failure) {
      if (!mountedRef.current) return;
      if (isConflictError(failure)) {
        setConflictDetected(true);
        setSaveError(t('远端记忆配置已更新，本次保存未覆盖。请点击「重新读取」后再确认保存。', 'Remote memory policy changed; nothing was overwritten. Reload latest policy and save again.'));
      } else {
        setSaveError(errorText(failure));
      }
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };

  const activeBackendError = useMemo(() => {
    if (!policy) return null;
    if (effectiveMode === 'file') return policy.fileMemory.error;
    if (effectiveMode === 'hindsight') return policy.hindsight.error;
    return null;
  }, [effectiveMode, policy]);

  const runtimeSummary = useMemo(() => {
    if (!policy) {
      return {
        tone: 'muted' as const,
        title: loading ? t('正在读取记忆策略…', 'Loading memory policy…') : t('记忆状态未知', 'Memory status unknown'),
        sub: t('统一管理本地文件笔记与 Hindsight 记忆后端。', 'Unified local file notes and Hindsight memory settings.'),
      };
    }

    if (effectiveMode === 'off') {
      const globalLabel = formatMemoryModeLabel(globalMode, t);
      return {
        tone: 'muted' as const,
        title: t('已关闭', 'Off'),
        sub: inheriting
          ? t('跟随中心全局默认（当前中心为关闭），既有数据原样保留。', 'Following Center default (currently Off); existing data is preserved.')
          : globalMode !== 'off'
            ? t(`已为本 Bot 独立关闭（不受中心「${globalLabel}」影响）。`, `Disabled independently for this Bot (unaffected by Center ${globalLabel}).`)
            : t('本 Bot 已独立设为关闭，既有数据原样保留。', 'Disabled independently for this Bot; existing data is preserved.'),
      };
    }

    if (effectiveMode === 'file') {
      const fileErr = policy.fileMemory.error;
      if (fileErr && !dirty) {
        return {
          tone: 'danger' as const,
          title: t('文件 Base 应用异常', 'File Base needs attention'),
          sub: fileErr.message || fileErr.code,
        };
      }
      const syncHint = dirty
        ? t('待保存生效', 'Pending save')
        : policy.fileMemory.runtimeApplied
          ? t('已生效', 'Applied')
          : t('同步中', 'Syncing');
      return {
        tone: 'live' as const,
        title: t('实际生效：文件 Base', 'Effective: File Base'),
        sub: inheriting
          ? t(`跟随中心默认 · 本地 notes.json · ${syncHint}`, `Follows Center default · Local notes.json · ${syncHint}`)
          : globalMode === 'off'
            ? t(`独立覆盖 · 不受中心关闭影响 · 本地 notes.json · ${syncHint}`, `Custom override · Active even when Center is Off · notes.json · ${syncHint}`)
            : t(`本 Bot 独立使用本地 notes.json · ${syncHint}`, `Using isolated local notes.json · ${syncHint}`),
      };
    }

    if (!urlValidation.ok) {
      return {
        tone: 'attention' as const,
        title: t('需完善 Hindsight 地址', 'Hindsight URL required'),
        sub: inheriting
          ? t('当前跟随中心 Hindsight，但中心尚未填写有效的服务地址。', 'Following Center Hindsight, but Center has no valid service URL yet.')
          : t('请填写有效的 Hindsight 服务地址后方可生效。', 'Enter a valid Hindsight service URL before enabling.'),
      };
    }

    const hsErr = policy.hindsight.error;
    if (hsErr && !dirty) {
      return {
        tone: 'danger' as const,
        title: t('Hindsight Base 应用异常', 'Hindsight Base needs attention'),
        sub: hsErr.message || hsErr.code,
      };
    }

    const roSuffix = effectiveWriteMode === 'read-only' ? t('（只读）', ' (Read-only)') : '';
    const syncHint = dirty
      ? t('待保存生效', 'Pending save')
      : policy.hindsight.runtimeApplied
        ? t('已生效', 'Applied')
        : t('同步中', 'Syncing');
    return {
      tone: 'live' as const,
      title: t(`实际生效：Hindsight Base${roSuffix}`, `Effective: Hindsight Base${roSuffix}`),
      sub: `${effectiveBaseUrl} · ${syncHint}`,
    };
  }, [dirty, effectiveBaseUrl, effectiveMode, effectiveWriteMode, globalMode, inheriting, loading, policy, t, urlValidation.ok]);

  const credStatusPill = useMemo(() => {
    switch (credStatus) {
      case 'loading':
        return { cls: 'is-muted', label: t('检查中…', 'Checking…') };
      case 'configured':
        return { cls: 'is-live', label: t('已配置密钥', 'Secret configured') };
      case 'unset':
        return { cls: 'is-attention', label: t('未写入密钥', 'Secret unset') };
      case 'missing':
        return { cls: 'is-attention', label: t('新凭据槽（写入密钥后创建）', 'New slot (save secret to create)') };
      default:
        return { cls: 'is-muted', label: t('未启用密钥', 'No API key') };
    }
  }, [credStatus, t]);

  const globalModeLabel = formatMemoryModeLabel(globalMode, t);
  const effectiveModeLabel = formatMemoryModeLabel(effectiveMode, t);
  const displayBotName = botName?.trim() || t('本 Bot', 'this Bot');

  const inheritHint = useMemo(() => {
    if (inheriting) {
      return t(`当前自动跟随中心全局策略；直接点击上方任意档位即可为「${displayBotName}」独立设置，无需额外确认。`, `Automatically following Center global policy; tap any tier above to configure "${displayBotName}" independently.`);
    }
    if (globalMode === 'off' && effectiveMode !== 'off') {
      return t(`「${displayBotName}」已独立启用 ${effectiveModeLabel}，即使中心全局关闭也持续独立生效。`, `"${displayBotName}" uses ${effectiveModeLabel} independently, even while Center global default is Off.`);
    }
    if (globalMode !== 'off' && effectiveMode === 'off') {
      return t(`已单独为「${displayBotName}」关闭记忆，不影响中心默认与其他 Bot。`, `Memory is turned off only for "${displayBotName}" without affecting Center defaults or other Bots.`);
    }
    return t(`当前使用「${displayBotName}」的独立策略，更改中心全局设置不会覆盖此处。`, `"${displayBotName}" uses an independent memory policy; Center global changes will not overwrite it.`);
  }, [displayBotName, effectiveMode, effectiveModeLabel, globalMode, inheriting, t]);

  const fileSyncLabel = useMemo(() => {
    if (!policy) return t('本地直写', 'Local only');
    if (dirty) return t('待保存生效', 'Pending save');
    if (policy.fileMemory.runtimeApplied) return t('已同步生效', 'Applied on device');
    if (policy.fileMemory.deploymentStatus === 'failed') return t('同步失败', 'Sync failed');
    return t('等待设备同步', 'Awaiting device sync');
  }, [dirty, policy, t]);

  const urlInputId = `${idPrefix}-hs-url`;
  const credInputId = `${idPrefix}-hs-cred`;
  const credSecretInputId = `${idPrefix}-hs-cred-secret`;
  const projectInputId = `${idPrefix}-hs-project`;
  const timeoutInputId = `${idPrefix}-hs-timeout`;
  const reflectTimeoutInputId = `${idPrefix}-hs-rtimeout`;
  const advBodyId = `${idPrefix}-hs-adv`;

  return (
    <section
      className={`mem-section is-${variant}`}
      aria-label={t('记忆能力', 'Memory')}
    >
      <div className="mem-section-head">
        <div className="mem-head-main">
          <div className="mem-title-row">
            <h3 className="mem-title">{t('记忆能力', 'Memory')}</h3>
            <span className="mem-pill is-accent">{t('三档统一模式', 'Unified 3-tier')}</span>
          </div>
          <p className="mem-sub">
            {t('默认跟随中心策略，也可为当前 Bot 独立切换关闭、文件 Base 或 Hindsight Base。', 'Follows Center default automatically, or independently switch between Off, File Base, and Hindsight Base.')}
          </p>
        </div>
        <div className="mem-head-actions">
          <button
            type="button"
            className="mem-btn is-ghost is-sm"
            disabled={loading || saving}
            onClick={() => void loadPolicy()}
            aria-label={t('刷新记忆配置', 'Refresh memory policy')}
          >
            <RefreshCw size={13} className={loading ? 'mem-spin' : undefined} aria-hidden="true" />
            <span>{t('刷新', 'Refresh')}</span>
          </button>
        </div>
      </div>

      {/* Effective Runtime Status Bar */}
      <div className={`mem-status-bar${statusPulse ? ' is-pulse' : ''}`} role="status">
        <span className={`mem-dot is-${runtimeSummary.tone}`} aria-hidden="true" />
        <div className="mem-status-main">
          <span className="mem-status-title">{runtimeSummary.title}</span>
          <span className="mem-status-sub">{runtimeSummary.sub}</span>
        </div>
        {policy ? (
          <span className={`mem-pill${inheriting ? '' : ' is-accent'}`}>
            {inheriting ? t('跟随中心', 'Follows Center') : t('已独立覆盖', 'Custom override')}
          </span>
        ) : null}
      </div>

      {loadError ? (
        <InlineBanner
          tone={unavailable ? 'info' : 'danger'}
          role={unavailable ? 'status' : 'alert'}
          compact
          title={loadError}
          actions={
            !unavailable && !authRequired ? (
              <button
                type="button"
                className="mem-btn is-link is-sm"
                disabled={loading}
                onClick={() => void loadPolicy()}
              >
                {t('重试', 'Retry')}
              </button>
            ) : authRequired && onOpenCenterAdmin ? (
              <button
                type="button"
                className="mem-btn is-link is-sm"
                onClick={onOpenCenterAdmin}
              >
                {t('前往中心管理', 'Open Center Admin')}
              </button>
            ) : undefined
          }
        />
      ) : null}

      {!unavailable && policy ? (
        <>
          {/* Inheritance Ribbon + Signature 3-Segment Sliding Control */}
          <div className="mem-mode-box">
            <div className="mem-inherit-bar">
              <span className={`mem-inherit-pill${inheriting ? '' : ' is-override'}`}>
                <Link2 size={13} aria-hidden="true" />
                <span>
                  {inheriting
                    ? t(`跟随中心默认（当前：${globalModeLabel}）`, `Follows Center default (currently: ${globalModeLabel})`)
                    : t(`已独立覆盖 · ${effectiveModeLabel}`, `Custom override · ${effectiveModeLabel}`)}
                </span>
              </span>
              {!inheriting ? (
                <button
                  type="button"
                  className="mem-btn is-link is-sm"
                  disabled={saving}
                  onClick={handleRestoreInherit}
                >
                  <RotateCcw size={13} aria-hidden="true" />
                  <span>{t('恢复跟随中心', 'Follow Center')}</span>
                </button>
              ) : null}
            </div>

            <MemorySegmentedControl
              value={effectiveMode}
              onChange={handleModeSelect}
              inherited={inheriting}
              disabled={saving || loading}
              ariaLabel={t('本 Bot 记忆模式', 'Bot memory mode')}
              idPrefix={`${idPrefix}-seg`}
            />

            <p className="mem-inherit-hint">{inheritHint}</p>
          </div>

          {/* Cross-Backend Isolation Notice (non-blocking) */}
          {switchNotice ? (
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
          ) : null}

          {/* Runtime diagnostic banner when active backend reported an error */}
          {activeBackendError && !dirty ? (
            <InlineBanner
              tone="attention"
              role="status"
              compact
              title={t(`设备同步提示：${activeBackendError.message || activeBackendError.code}`, `Device sync notice: ${activeBackendError.message || activeBackendError.code}`)}
            />
          ) : null}

          {/* Mode Panel: OFF */}
          {effectiveMode === 'off' ? (
            <div className="mem-mode-panel">
              <div className="mem-off-caption">
                <ShieldAlert size={16} aria-hidden="true" />
                <div>
                  {t('此 Bot 当前未启用记忆。已有的本地 notes.json 与远端 Hindsight 记忆均会安全保留，重新开启后可立即恢复读取。', 'Memory is disabled for this Bot. Existing local notes.json and remote Hindsight data stay preserved and resume immediately if re-enabled.')}
                </div>
              </div>
            </div>
          ) : null}

          {/* Mode Panel: FILE BASE */}
          {effectiveMode === 'file' ? (
            <div className="mem-mode-panel">
              <div className="mem-file-card">
                <div className="mem-file-head">
                  <div className="mem-file-title">
                    <span className="mem-file-icon" aria-hidden="true">
                      <FileText size={16} />
                    </span>
                    <span>
                      {botName
                        ? t(`${botName} · 本地笔记文件`, `${botName} · Local notes file`)
                        : t('本地文件记忆（零配置即开即用）', 'Local file memory (zero-config ready)')}
                    </span>
                  </div>
                  <span className="mem-pill is-live">{t('即刻就绪', 'Ready')}</span>
                </div>
                <p className="mem-file-desc">
                  {t('采用轻量本地 JSON 笔记，无需配置外部地址或 API 密钥。本 Bot 拥有独立隔离的笔记空间。', 'Uses lightweight local JSON notes with zero external server or API key required. Each Bot gets an isolated note store.')}
                </p>
                <dl className="mem-file-kv-grid">
                  <div className="mem-file-kv">
                    <dt>{t('本地文件', 'Local file')}</dt>
                    <dd className="mem-mono">notes.json</dd>
                  </div>
                  <div className="mem-file-kv">
                    <dt>{t('单 Bot 容量上限', 'Capacity per Bot')}</dt>
                    <dd>{t('最多 100 条笔记', 'Up to 100 notes')}</dd>
                  </div>
                  <div className="mem-file-kv">
                    <dt>{t('运行状态', 'Status')}</dt>
                    <dd>{fileSyncLabel}</dd>
                  </div>
                </dl>
              </div>
            </div>
          ) : null}

          {/* Mode Panel: HINDSIGHT BASE (Inherited Read-only Preview) */}
          {effectiveMode === 'hindsight' && inheriting ? (
            <div className="mem-mode-panel">
              <div className="mem-inherited-preview">
                <div className="mem-inherited-head">
                  <span className="mem-inherited-title">
                    {t('沿用中心 Hindsight 参数', 'Inherited Center Hindsight settings')}
                  </span>
                  <button
                    type="button"
                    className="mem-btn is-link is-sm"
                    disabled={saving}
                    onClick={handlePromoteHindsightOverride}
                  >
                    {t('独立覆盖参数', 'Override settings')}
                  </button>
                </div>

                {!globalUrlValidation.ok ? (
                  <div className="mem-notice is-attention" role="status">
                    <TriangleAlert size={16} className="mem-notice-icon" aria-hidden="true" />
                    <div className="mem-notice-body">
                      {t('中心全局的 Hindsight 服务地址尚未完善，本 Bot 暂无法连接。请在中心补全地址，或点击右上角为本 Bot 独立填写。', 'Center Hindsight service URL is missing or invalid. Configure it in Center Admin, or click Override settings above for this Bot.')}
                    </div>
                  </div>
                ) : null}

                <dl className="mem-inherited-kv">
                  <div className="mem-inherited-kv-row">
                    <dt>{t('服务地址', 'Service URL')}</dt>
                    <dd className="mem-mono">
                      {globalBaseUrl || (
                        <span className="mem-inherited-missing">{t('未填写', 'Not set')}</span>
                      )}
                    </dd>
                  </div>
                  <div className="mem-inherited-kv-row">
                    <dt>{t('API 密钥引用', 'API key ref')}</dt>
                    <dd className="mem-mono">{globalApiKeyRef || t('不使用密钥', 'No API key')}</dd>
                  </div>
                  <div className="mem-inherited-kv-row">
                    <dt>{t('项目标识', 'Project ID')}</dt>
                    <dd className="mem-mono">{globalProjectId || t('（默认）', '(Default)')}</dd>
                  </div>
                  <div className="mem-inherited-kv-row">
                    <dt>{t('记忆用途', 'Memory use')}</dt>
                    <dd>
                      {globalAgentUse === 'conversation'
                        ? t('生活对话', 'Conversation')
                        : t('编程', 'Coding')}
                    </dd>
                  </div>
                  <div className="mem-inherited-kv-row">
                    <dt>{t('读写权限', 'Access mode')}</dt>
                    <dd>
                      {globalWriteMode === 'read-only'
                        ? t('只读', 'Read-only')
                        : t('读写', 'Read & Write')}
                    </dd>
                  </div>
                  <div className="mem-inherited-kv-row">
                    <dt>{t('共享笔记库', 'Shared notes')}</dt>
                    <dd>{globalSharedMemory ? t('已启用', 'Enabled') : t('未启用', 'Disabled')}</dd>
                  </div>
                </dl>
              </div>
            </div>
          ) : null}

          {/* Mode Panel: HINDSIGHT BASE (Independent Override Editor) */}
          {effectiveMode === 'hindsight' && !inheriting ? (
            <div className="mem-mode-panel">
              <div className="mem-hindsight-form">
                <div className="mem-inline-between">
                  <span className="mem-inherited-title">
                    {t('Hindsight 独立参数', 'Hindsight override settings')}
                  </span>
                  <span className="mem-pill is-accent">{t('独立配置', 'Independent')}</span>
                </div>

                <div className="mem-hindsight-card">
                  {/* baseUrl */}
                  <div className="mem-field">
                    <div className="mem-field-head">
                      <label className="mem-field-label" htmlFor={urlInputId}>
                        <span>{t('Hindsight 服务地址', 'Hindsight service URL')}</span>
                        <span className="mem-req" aria-hidden="true">*</span>
                      </label>
                      {overrideBaseUrl && globalBaseUrl ? (
                        <button
                          type="button"
                          className="mem-btn is-link is-sm"
                          disabled={saving}
                          onClick={() => updateOverrideField('baseUrl', undefined)}
                        >
                          {t('沿用中心地址', 'Inherit Center URL')}
                        </button>
                      ) : null}
                    </div>
                    <input
                      ref={urlInputRef}
                      id={urlInputId}
                      type="url"
                      className={`mem-input mem-mono${!urlValidation.ok ? ' is-invalid' : ''}`}
                      placeholder={globalBaseUrl
                        ? t(`留空沿用中心：${globalBaseUrl}`, `Leave blank to inherit: ${globalBaseUrl}`)
                        : 'https://hindsight.example.com'}
                      autoComplete="off"
                      disabled={saving}
                      value={overrideBaseUrl}
                      onChange={event => updateOverrideField('baseUrl', event.target.value)}
                    />
                    {!urlValidation.ok ? (
                      <p className="mem-field-error" role="alert">
                        <TriangleAlert size={13} aria-hidden="true" />
                        <span>{formatHindsightBaseUrlError(urlValidation.code, t)}</span>
                      </p>
                    ) : (
                      <p className="mem-field-help">
                        {t('远端服务请使用 https://；本机调试支持 http://localhost / 127.0.0.1 / [::1]。', 'Use https:// for remote endpoints; loopback http:// (localhost / 127.0.0.1 / [::1]) is supported locally.')}
                      </p>
                    )}
                  </div>

                  {/* apiKeyRef (safe credential reference + inline secret writer) */}
                  <div className="mem-field">
                    <div className="mem-field-head">
                      <label className="mem-field-label" htmlFor={credInputId}>
                        <span>{t('API 密钥引用', 'API key reference')}</span>
                      </label>
                      <span className={`mem-pill ${credStatusPill.cls}`}>
                        {credStatusPill.label}
                      </span>
                    </div>
                    <div className="mem-cred-box">
                      <div className="mem-inline-row is-nowrap">
                        <input
                          id={credInputId}
                          type="text"
                          className="mem-input mem-mono mem-flex-1"
                          placeholder={globalApiKeyRef
                            ? t(`留空沿用中心：${globalApiKeyRef}`, `Leave blank to inherit: ${globalApiKeyRef}`)
                            : t('输入中心凭据槽 ID（无鉴权可留空）', 'Enter Center credential ID (optional)')}
                          autoComplete="off"
                          disabled={saving || credSaving}
                          value={overrideApiKeyRef}
                          onChange={event => updateOverrideField('apiKeyRef', event.target.value)}
                        />
                        {overrideApiKeyRef ? (
                          <button
                            type="button"
                            className="mem-btn is-ghost is-sm"
                            disabled={saving || credSaving}
                            onClick={() => updateOverrideField('apiKeyRef', undefined)}
                          >
                            {t('清除', 'Clear')}
                          </button>
                        ) : null}
                      </div>

                      {trimmedApiKeyRef && !saving ? (
                        <div className="mem-field">
                          <label className="mem-field-help" htmlFor={credSecretInputId}>
                            {t('写入或更新该凭据槽密钥（仅保存在中心，不回显）', 'Write or rotate secret for this slot (stored on Center, never echoed)')}
                          </label>
                          <div className="mem-inline-row is-nowrap">
                            <input
                              id={credSecretInputId}
                              type="password"
                              className="mem-input mem-flex-1"
                              autoComplete="new-password"
                              placeholder={t('输入新密钥后点击保存密钥', 'Enter secret and click Save secret')}
                              value={credSecret}
                              disabled={credSaving}
                              onChange={event => {
                                setCredSecret(event.target.value);
                                if (credError) setCredError('');
                              }}
                            />
                            <button
                              type="button"
                              className="mem-btn is-sm"
                              disabled={!credSecret || credSaving}
                              aria-busy={credSaving || undefined}
                              onClick={() => void handleSaveCredentialSecret()}
                            >
                              {credSaving ? t('保存中…', 'Saving…') : t('保存密钥', 'Save secret')}
                            </button>
                          </div>
                        </div>
                      ) : null}

                      {credError ? (
                        <p className="mem-field-error" role="alert">
                          <TriangleAlert size={13} aria-hidden="true" />
                          <span>{credError}</span>
                        </p>
                      ) : null}
                    </div>
                    <p className="mem-field-help">
                      {t('配置中仅保存中心凭据槽名称，不写入密钥明文。', 'Only the Center credential slot name is stored in config; secrets are never saved in plaintext.')}
                    </p>
                  </div>

                  {/* projectId */}
                  <div className="mem-field">
                    <div className="mem-field-head">
                      <label className="mem-field-label" htmlFor={projectInputId}>
                        <span>{t('项目标识', 'Project ID')}</span>
                        <span className="mem-field-key">projectId</span>
                      </label>
                      {overrideProjectId && globalProjectId ? (
                        <button
                          type="button"
                          className="mem-btn is-link is-sm"
                          disabled={saving}
                          onClick={() => updateOverrideField('projectId', undefined)}
                        >
                          {t('沿用中心项目', 'Inherit Center project')}
                        </button>
                      ) : null}
                    </div>
                    <input
                      id={projectInputId}
                      type="text"
                      className="mem-input mem-mono"
                      maxLength={256}
                      placeholder={globalProjectId
                        ? t(`留空沿用中心：${globalProjectId}`, `Leave blank to inherit: ${globalProjectId}`)
                        : t('如 weekly-reports', 'e.g. weekly-reports')}
                      disabled={saving}
                      value={overrideProjectId}
                      onChange={event => updateOverrideField('projectId', event.target.value)}
                    />
                    <p className="mem-field-help">
                      {t('兼容旧字段 topic；修改该值会切换到另一套隔离的项目记忆库。', 'Compatible with legacy topic field; changing this switches to a separate isolated memory bank.')}
                    </p>
                  </div>

                  {/* agentUse */}
                  <div className="mem-field">
                    <span className="mem-field-label" id={`${idPrefix}-use-label`}>
                      {t('记忆用途', 'Memory use')}
                    </span>
                    <div
                      className="mem-choice-group"
                      role="radiogroup"
                      aria-labelledby={`${idPrefix}-use-label`}
                    >
                      <button
                        type="button"
                        role="radio"
                        aria-checked={effectiveAgentUse === 'coding'}
                        className={`mem-choice-btn${effectiveAgentUse === 'coding' ? ' is-active' : ''}`}
                        disabled={saving}
                        onClick={() => updateOverrideField('agentUse', 'coding')}
                      >
                        {t('编程', 'Coding')}
                      </button>
                      <button
                        type="button"
                        role="radio"
                        aria-checked={effectiveAgentUse === 'conversation'}
                        className={`mem-choice-btn${effectiveAgentUse === 'conversation' ? ' is-active' : ''}`}
                        disabled={saving}
                        onClick={() => updateOverrideField('agentUse', 'conversation')}
                      >
                        {t('生活对话', 'Conversation')}
                      </button>
                    </div>
                  </div>

                  {/* mode (read-write / read-only) */}
                  <div className="mem-field">
                    <span className="mem-field-label" id={`${idPrefix}-rw-label`}>
                      {t('读写权限', 'Access mode')}
                    </span>
                    <div
                      className="mem-choice-group"
                      role="radiogroup"
                      aria-labelledby={`${idPrefix}-rw-label`}
                    >
                      <button
                        type="button"
                        role="radio"
                        aria-checked={effectiveWriteMode === 'read-write'}
                        className={`mem-choice-btn${effectiveWriteMode === 'read-write' ? ' is-active' : ''}`}
                        disabled={saving}
                        onClick={() => updateOverrideField('mode', 'read-write')}
                      >
                        {t('读写（自动留存 + 写入）', 'Read & Write')}
                      </button>
                      <button
                        type="button"
                        role="radio"
                        aria-checked={effectiveWriteMode === 'read-only'}
                        className={`mem-choice-btn${effectiveWriteMode === 'read-only' ? ' is-active' : ''}`}
                        disabled={saving}
                        onClick={() => updateOverrideField('mode', 'read-only')}
                      >
                        {t('只读（仅检索已有记忆）', 'Read-only')}
                      </button>
                    </div>
                  </div>

                  {/* sharedMemory */}
                  <div className="mem-field">
                    <div className="mem-switch-row">
                      <div className="mem-switch-text">
                        <span className="mem-field-label">
                          <span>{t('共享笔记库', 'Shared notes bank')}</span>
                          <span className="mem-field-key">sharedMemory</span>
                        </span>
                        <span className="mem-field-help">
                          {t('在当前项目下增加显式笔记库，仅存显式写入笔记，不自动保存全量对话。', 'Adds an explicit notes bank for this project without storing full chat transcripts.')}
                        </span>
                      </div>
                      <Switch
                        checked={effectiveSharedMemory}
                        label={t('启用本 Bot 共享笔记库', 'Enable shared notes bank for this Bot')}
                        disabled={saving}
                        onCheckedChange={checked => updateOverrideField('sharedMemory', checked)}
                      />
                    </div>
                  </div>

                  {/* Collapsible Advanced Timeouts */}
                  <div className="mem-field">
                    <div className="mem-adv-disclosure">
                      <button
                        type="button"
                        className="mem-adv-trigger"
                        aria-expanded={advOpen}
                        aria-controls={advBodyId}
                        onClick={() => setAdvOpen(prev => !prev)}
                      >
                        <span>{t('高级超时参数', 'Advanced timeouts')}</span>
                        <span className="mem-adv-summary mem-mono">
                          <span>{`${effectiveTimeoutMs}ms / ${effectiveReflectTimeoutMs}ms`}</span>
                          <ChevronDown
                            size={15}
                            className={`mem-adv-chev${advOpen ? ' is-open' : ''}`}
                            aria-hidden="true"
                          />
                        </span>
                      </button>
                      <div id={advBodyId}>
                        <SmoothExpand open={advOpen}>
                          <div className="mem-adv-body mem-grid-2">
                            <div className="mem-field">
                              <label className="mem-field-label" htmlFor={timeoutInputId}>
                                {t('请求超时（毫秒）', 'Request timeout (ms)')}
                              </label>
                              <input
                                id={timeoutInputId}
                                type="number"
                                min={1}
                                max={MAX_TIMEOUT_MS}
                                step={1}
                                className="mem-input mem-mono"
                                placeholder={String(globalTimeoutMs ?? DEFAULT_TIMEOUT_MS)}
                                disabled={saving}
                                value={readOptionalNumber(draftOverrides.timeoutMs) ?? ''}
                                onChange={event => {
                                  const raw = event.target.value.trim();
                                  if (!raw) {
                                    updateOverrideField('timeoutMs', undefined);
                                    return;
                                  }
                                  const parsed = parseInt(raw, 10);
                                  if (Number.isFinite(parsed) && parsed >= 1 && parsed <= MAX_TIMEOUT_MS) {
                                    updateOverrideField('timeoutMs', parsed);
                                  }
                                }}
                              />
                            </div>
                            <div className="mem-field">
                              <label className="mem-field-label" htmlFor={reflectTimeoutInputId}>
                                {t('反思超时（毫秒）', 'Reflect timeout (ms)')}
                              </label>
                              <input
                                id={reflectTimeoutInputId}
                                type="number"
                                min={1}
                                max={MAX_TIMEOUT_MS}
                                step={1}
                                className="mem-input mem-mono"
                                placeholder={String(globalReflectTimeoutMs ?? DEFAULT_REFLECT_TIMEOUT_MS)}
                                disabled={saving}
                                value={readOptionalNumber(draftOverrides.reflectTimeoutMs) ?? ''}
                                onChange={event => {
                                  const raw = event.target.value.trim();
                                  if (!raw) {
                                    updateOverrideField('reflectTimeoutMs', undefined);
                                    return;
                                  }
                                  const parsed = parseInt(raw, 10);
                                  if (Number.isFinite(parsed) && parsed >= 1 && parsed <= MAX_TIMEOUT_MS) {
                                    updateOverrideField('reflectTimeoutMs', parsed);
                                  }
                                }}
                              />
                            </div>
                          </div>
                        </SmoothExpand>
                      </div>
                    </div>
                  </div>

                  {/* Connection Probe Row */}
                  <div className="mem-field">
                    <div className="mem-probe-bar">
                      <div
                        className={`mem-probe-result is-${probeState?.tone ?? 'muted'}`}
                        role="status"
                      >
                        <span>
                          {probeState?.text ?? t('验证本 Bot 到 Hindsight 服务的连通性', 'Verify connectivity from Center/Bot to Hindsight')}
                        </span>
                      </div>
                      <button
                        type="button"
                        className="mem-btn is-sm"
                        disabled={probing || saving}
                        aria-busy={probing || undefined}
                        onClick={() => void handleProbe()}
                      >
                        {probing ? (
                          <Loader2 size={14} className="mem-spin" aria-hidden="true" />
                        ) : (
                          <ArrowRight size={14} aria-hidden="true" />
                        )}
                        <span>{probing ? t('探测中…', 'Probing…') : t('测试连接', 'Test connection')}</span>
                      </button>
                    </div>
                  </div>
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
              actions={
                conflictDetected ? (
                  <button
                    type="button"
                    className="mem-btn is-link is-sm"
                    disabled={loading}
                    onClick={() => void loadPolicy()}
                  >
                    {t('重新读取', 'Reload latest')}
                  </button>
                ) : undefined
              }
            />
          ) : null}

          {/* Dirty Save / Discard Footer */}
          <div className="mem-savebar">
            <div className={`mem-savebar-status${dirty ? ' is-dirty' : ''}`}>
              {dirty ? <span className="mem-dirty-dot" aria-hidden="true" /> : null}
              <span>
                {dirty
                  ? t('有未保存的记忆设置更改', 'Unsaved memory setting changes')
                  : t('记忆设置已同步', 'Memory settings synced')}
              </span>
            </div>
            <div className="mem-savebar-actions">
              {dirty ? (
                <button
                  type="button"
                  className="mem-btn is-ghost is-sm"
                  disabled={saving}
                  onClick={handleDiscard}
                >
                  {t('撤销', 'Discard')}
                </button>
              ) : null}
              <button
                type="button"
                className="mem-btn is-primary is-sm"
                disabled={!dirty || saving}
                aria-busy={saving || undefined}
                onClick={() => void handleSave()}
              >
                {saving ? t('保存中…', 'Saving…') : t('保存设置', 'Save settings')}
              </button>
            </div>
          </div>
        </>
      ) : null}
    </section>
  );
}
