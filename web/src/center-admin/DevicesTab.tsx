import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type * as React from 'react';
import { Archive, ArrowLeft, Check, Pencil, Plus, QrCode, RefreshCw, Search, X } from 'lucide-react';
import { registerOverlayBackHandler } from '../components/ui/overlayStack';
import { publishBotModelConfigChange } from '../bot-settings/modelConfigSync';
import { applyBotModelOverridePatch } from '../../../center-contract/model-selection.js';
import { LabelStack } from '../layout';
import { LearningPolicyFields } from '../learning/LearningPolicyFields';
import { useLearningPolicy } from '../learning/useLearningPolicy';
import { BotMemorySection } from '../memory/BotMemorySection';
import { isMemoryPluginPackageId } from '../memory/types';
import { useText } from '../ui';
import { currentBotModelRefs } from './botModelDisplay';
import { BotAvatarImage } from './BotAvatarImage';
import { readTabCache, writeTabCache } from './cache';
import { createBotRecords, botCreateAttempt, botCreateReceipt, initialBotModelPatch, pendingBotCreation, type BotCreation } from './createBot';
import { RemoveDeviceDialog } from './RemoveDeviceDialog';
import { CenterApiError, errorMessage } from './transport';
import type { CenterApi } from './transport';
import { useCaList, CaLoadError } from './useCaList';
import {
  ActionMenu,
  CaConfirmDialog,
  CaDisclosure,
  CaModal,
  CaNotice,
  CaQrBox,
  CaRefreshBar,
  CaSectionSkeleton,
  CaSegmented,
  CaSwitch,
  CaToolbarSkeleton,
  CopyButton,
  botKey,
  formatCountdown,
  formatTime,
  newRequestId,
  platformLabel,
  useUiLocale,
} from './primitives';
import type {
  ActivePairingCodeInfo,
  BotCapabilityEntry,
  BotModelConfig,
  CenterBotRef,
  CenterDevice,
  CreatePairingCodeResponse,
  DeviceRuntimeStatus,
  ModelPickerResponse,
  PairingCaState,
} from './types';

type TranslateFn = (zh: string, en: string) => string;

function formatRuntimeSummary(
  runtime: DeviceRuntimeStatus,
  t: TranslateFn,
): {
  text: string;
  pillTone: 'ok' | 'info' | 'warn' | 'danger' | 'muted';
  showPill: boolean;
  detailTitle?: string;
} {
  const rev = runtime.appliedRevision ?? runtime.desiredRevision;
  const capErrCount = runtime.capabilityErrors.length;
  const detailTitle =
    runtime.error?.message ||
    (capErrCount > 0
      ? runtime.capabilityErrors.map(e => `${e.botId}: ${e.error.code}`).join('; ')
      : undefined);

  switch (runtime.status) {
    case 'applied':
      if (capErrCount > 0) {
        return {
          text: t(`已同步 · ${capErrCount} 项能力异常`, `Synced · ${capErrCount} capability ${capErrCount === 1 ? 'error' : 'errors'}`),
          pillTone: 'warn',
          showPill: true,
          detailTitle,
        };
      }
      return {
        text: t(`配置已同步 (r${rev})`, `Config synced (r${rev})`),
        pillTone: 'ok',
        showPill: false,
        detailTitle,
      };
    case 'applying':
      return {
        text: t(`正在应用配置 (r${runtime.desiredRevision})`, `Applying config (r${runtime.desiredRevision})`),
        pillTone: 'info',
        showPill: true,
        detailTitle,
      };
    case 'waiting-idle':
      return {
        text: t(`等待空闲应用 (r${runtime.desiredRevision})`, `Waiting for idle (r${runtime.desiredRevision})`),
        pillTone: 'warn',
        showPill: true,
        detailTitle,
      };
    case 'failed':
      return {
        text: runtime.error?.code
          ? t(`配置应用失败 (${runtime.error.code})`, `Config apply failed (${runtime.error.code})`)
          : t('配置应用失败', 'Config apply failed'),
        pillTone: 'danger',
        showPill: true,
        detailTitle,
      };
    default:
      return {
        text: t(`配置待同步 (r${runtime.desiredRevision})`, `Sync pending (r${runtime.desiredRevision})`),
        pillTone: 'muted',
        showPill: false,
        detailTitle,
      };
  }
}

interface PendingPairingState {
  id: string;
  code: string;
  expiresAt: string;
  includesCa: boolean;
  target: { deviceId: string; name: string } | null;
}

type DevicesModal =
  | null
  | { kind: 'pairing' }
  | { kind: 'ca' }
  | { kind: 'create-bot'; device: CenterDevice; error?: string }
  | { kind: 'abandon-create'; record: BotCreation }
  | { kind: 'reading-sync'; device: CenterDevice; credentialVersion: string }
  | { kind: 'remove-device'; device: CenterDevice }
  | { kind: 'delete-bot'; bot: CenterBotRef };

interface DevicesCacheData {
  devices: CenterDevice[];
  bots: CenterBotRef[];
  picker: ModelPickerResponse | null;
  pendingPairing: PendingPairingState | null;
  creations: ReturnType<typeof createBotRecords>;
  runtimeByDevice?: Record<string, DeviceRuntimeStatus>;
}

interface SavedBotProfileSnapshot {
  name: string;
  description: string;
  cwd: string;
}

export function DevicesTab({
  api,
  active = true,
  cacheKey = 'default',
  onConfigureBot,
  renderQr,
  onRegisterBackHandler,
}: {
  api: CenterApi;
  active?: boolean;
  cacheKey?: string;
  onConfigureBot?: (deviceId: string, botId: string) => void;
  renderQr?: (value: string, label: string) => React.ReactNode;
  onRegisterBackHandler?: (handler: () => boolean) => () => void;
}): React.JSX.Element {
  const t = useText();
  const locale = useUiLocale();
  const idPrefix = useId();

  const initialCache = useMemo(
    () => readTabCache<DevicesCacheData>(cacheKey, 'devices')?.data ?? null,
    [cacheKey],
  );

  const [devices, setDevices] = useState<CenterDevice[]>(() => initialCache?.devices ?? []);
  const [bots, setBots] = useState<CenterBotRef[]>(() => initialCache?.bots ?? []);
  const [directoryQuery, setDirectoryQuery] = useState('');
  const directorySearchRef = useRef<HTMLInputElement>(null);
  const [picker, setPicker] = useState<ModelPickerResponse | null>(() => initialCache?.picker ?? null);
  const [runtimeByDevice, setRuntimeByDevice] = useState<Record<string, DeviceRuntimeStatus>>(
    () => initialCache?.runtimeByDevice ?? {},
  );
  const [nowMs, setNowMs] = useState(() => Date.now());

  const devicesRef = useRef(devices);
  devicesRef.current = devices;
  const tRef = useRef(t);
  tRef.current = t;
  const runtimeGenRef = useRef(0);
  const botEditorGenRef = useRef(0);
  // A directory refresh can supersede the model labels, never the editor's CAS revision.
  const modelReads = useRef({ started: 0, directory: 0, picker: 0, editor: 0 });

  // Unified mutually exclusive modal state (zero overlapping modals)
  const [activeModal, setActiveModal] = useState<DevicesModal>(null);

  // Inline device rename & device row busy state
  const [renamingDeviceId, setRenamingDeviceId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [renamingBusy, setRenamingBusy] = useState(false);
  const [oauthBusyId, setOauthBusyId] = useState<string | null>(null);
  const [readingSyncBusy, setReadingSyncBusy] = useState(false);
  const [deletingBot, setDeletingBot] = useState(false);
  const [deleteBotError, setDeleteBotError] = useState('');

  // Pairing code state (preserved across modal closes; never revoked on dismiss)
  const [pendingPairing, setPendingPairing] = useState<PendingPairingState | null>(() => {
    const cached = initialCache?.pendingPairing ?? null;
    if (cached && new Date(cached.expiresAt).getTime() > Date.now()) return cached;
    return null;
  });
  const [pairingBusy, setPairingBusy] = useState(false);

  // Private CA certificate modal state
  const [caState, setCaState] = useState<PairingCaState | null>(null);
  const [caDraft, setCaDraft] = useState('');
  const [caBusy, setCaBusy] = useState(false);
  const [caFormError, setCaFormError] = useState('');
  const [caFormNotice, setCaFormNotice] = useState('');

  const [creations] = useState(() => initialCache?.creations ?? createBotRecords());
  const createRecords = useSyncExternalStore(creations.subscribe, creations.read, creations.read);
  const createGeneration = useRef(0);
  useLayoutEffect(() => () => { createGeneration.current += 1; }, [api, cacheKey]);

  // In-page Bot configuration sub-view (used when onConfigureBot is not supplied)
  const [cfgBot, setCfgBot] = useState<CenterBotRef | null>(null);
  const [cfgTab, setCfgTab] = useState<'basic' | 'caps' | 'learning'>('basic');
  const [cfgLoading, setCfgLoading] = useState(false);
  const [cfgModelBusy, setCfgModelBusy] = useState(false);
  const [cfgProfileBusy, setCfgProfileBusy] = useState(false);
  const [togglingCapId, setTogglingCapId] = useState<string | null>(null);
  const [cfgInlineError, setCfgInlineError] = useState('');
  const [cfgInlineNotice, setCfgInlineNotice] = useState('');
  const [cfgName, setCfgName] = useState('');
  const [cfgDesc, setCfgDesc] = useState('');
  const [cfgCwd, setCfgCwd] = useState('');
  const [cfgCwdRev, setCfgCwdRev] = useState(0);
  const [savedProfile, setSavedProfile] = useState<SavedBotProfileSnapshot>({
    name: '',
    description: '',
    cwd: '',
  });
  const [cfgModel, setCfgModel] = useState<BotModelConfig | null>(null);
  const [cfgCaps, setCfgCaps] = useState<BotCapabilityEntry[]>([]);
  const [memoryPolicySupported, setMemoryPolicySupported] = useState(false);
  const policy = useLearningPolicy({
    api,
    deviceId: cfgBot?.deviceId ?? '',
    botId: cfgBot?.botId ?? '',
    active: active && Boolean(cfgBot) && cfgTab === 'learning',
  });

  const refreshRuntimeStatuses = useCallback(
    async (deviceList: readonly CenterDevice[]) => {
      if (deviceList.length === 0) {
        runtimeGenRef.current += 1;
        setRuntimeByDevice({});
        return;
      }
      const gen = ++runtimeGenRef.current;
      const entries = await Promise.all(
        deviceList.map(d =>
          api
            .getDeviceRuntimeStatus(d.deviceId)
            .then(st => [d.deviceId, st] as const)
            .catch(() => null),
        ),
      );
      if (gen !== runtimeGenRef.current) return;
      setRuntimeByDevice(prev => {
        const next: Record<string, DeviceRuntimeStatus> = {};
        for (const d of deviceList) {
          if (prev[d.deviceId]) next[d.deviceId] = prev[d.deviceId];
        }
        for (const entry of entries) {
          if (entry) next[entry[0]] = entry[1];
        }
        return next;
      });
    },
    [api],
  );

  const { hasLoaded, initialError, refreshing, runLoad, invalidate, setError, setNotice } = useCaList({
    tab: 'devices',
    api,
    active,
    cacheKey,
    hasCache: initialCache !== null,
    load: async current => {
      const read = ++modelReads.current.started;
      const [sync, activeCodes] = await Promise.all([
        api.getBotSync(),
        api.listActivePairingCodes().catch(() => [] as ActivePairingCodeInfo[]),
      ]);
      if (!current()) return;
      // Read the default after the directory: two parallel endpoints are not an atomic model snapshot.
      const [pickerRes, devList] = await Promise.all([
        api.getModelPicker().catch(() => null),
        api.listDevices({ readingSync: true }).catch(() => sync.devices),
      ]);
      if (!current()) return;
      const mergedDevices = devList.length > 0 ? devList : sync.devices;
      if (pickerRes && read > modelReads.current.picker) {
        modelReads.current.picker = read;
        setPicker(pickerRes);
      }
      if (read < modelReads.current.directory) return;
      modelReads.current.directory = read;
      setDevices(mergedDevices);
      setBots(sync.bots ?? []);
      void refreshRuntimeStatuses(mergedDevices);

      const valid = activeCodes.find(c => c.status === 'pending' && new Date(c.expiresAt).getTime() > Date.now());
      if (valid) {
        setPendingPairing(prev => {
          if (prev?.id === valid.id || !valid.code) return prev;
          return {
            id: valid.id,
            code: valid.code,
            expiresAt: valid.expiresAt,
            includesCa: valid.includesCa,
            target: valid.target,
          };
        });
      }
    },
    loadError: err => errorMessage(err, t('加载设备与 Bot 失败，请重试', 'Failed to load devices and Bots. Please try again.')),
  });

  useEffect(() => {
    return () => {
      runtimeGenRef.current += 1;
      botEditorGenRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (!hasLoaded) return;
    writeTabCache<DevicesCacheData>(cacheKey, 'devices', {
      // Only a fresh password-authenticated response can offer the trust action.
      devices: devices.map(({ readingSyncEnabled, readingSyncCredentialVersion, ...device }) => device),
      bots,
      picker,
      pendingPairing,
      creations,
      runtimeByDevice,
    });
  }, [bots, cacheKey, creations, devices, hasLoaded, pendingPairing, picker, runtimeByDevice]);

  useEffect(() => {
    for (const record of createRecords) {
      if (record.status !== 'created') continue;
      const { bot } = record;
      if (!bots.some(b => b.deviceId === bot.deviceId && b.botId === bot.botId)) continue;
      creations.replace(record, null);
      if (!activeModal && !cfgBot) setNotice(t(`已创建 Bot「${bot.name}」`, `Created Bot "${bot.name}"`));
    }
  }, [activeModal, bots, cfgBot, createRecords, creations, setNotice, t]);

  const hasInFlightRuntime = useMemo(
    () =>
      devices.some(d => {
        const st = runtimeByDevice[d.deviceId]?.status;
        return st === 'pending' || st === 'applying' || st === 'waiting-idle';
      }),
    [devices, runtimeByDevice],
  );

  // Active-tab device runtime status polling (paused when tab is hidden)
  useEffect(() => {
    if (!active || devices.length === 0) return;
    const intervalMs = hasInFlightRuntime ? 3000 : 15000;
    const timer = window.setInterval(() => {
      if (!document.hidden) void refreshRuntimeStatuses(devicesRef.current);
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [active, devices.length, hasInFlightRuntime, refreshRuntimeStatuses]);

  // Countdown tick & pairing status poll (paused when tab is hidden)
  useEffect(() => {
    if (!active || !pendingPairing) return;
    setNowMs(Date.now());
    let disposed = false;
    let checking = false;
    const checkPairing = () => {
      if (checking || document.hidden) return;
      checking = true;
      void api
        .getPairingCode(pendingPairing.id)
        .then(state => {
          if (disposed) return;
          if (state.status === 'redeemed') {
            const t = tRef.current;
            setPendingPairing(null);
            setActiveModal(prev => (prev?.kind === 'pairing' ? null : prev));
            const deviceName = state.device?.name || t('新设备', 'New device');
            setNotice(t(`设备「${deviceName}」已扫码绑定成功`, `Device "${deviceName}" paired successfully`));
            void runLoad();
          } else if (state.status === 'expired' || state.status === 'revoked') {
            invalidate();
            setPendingPairing(null);
          }
        })
        .catch(() => {
          // Ignore transient poll errors
        })
        .finally(() => { checking = false; });
    };
    const tickTimer = window.setInterval(() => setNowMs(Date.now()), 1000);
    const pollTimer = window.setInterval(checkPairing, 2000);

    return () => {
      disposed = true;
      window.clearInterval(tickTimer);
      window.clearInterval(pollTimer);
    };
  }, [active, api, invalidate, pendingPairing, runLoad, setNotice]);

  // Clear expired local pairing banner
  useEffect(() => {
    if (pendingPairing && new Date(pendingPairing.expiresAt).getTime() <= nowMs) {
      setPendingPairing(null);
    }
  }, [nowMs, pendingPairing]);

  const closeBuiltinBotConfig = useCallback(() => {
    botEditorGenRef.current += 1;
    setCfgBot(null);
    setMemoryPolicySupported(false);
    setCfgLoading(false);
    setCfgProfileBusy(false);
    setCfgModelBusy(false);
    setTogglingCapId(null);
    setCfgInlineError('');
    setCfgInlineNotice('');
  }, []);

  const hasCfgBot = Boolean(cfgBot);
  const closeBuiltinBotConfigRef = useRef(closeBuiltinBotConfig);
  closeBuiltinBotConfigRef.current = closeBuiltinBotConfig;

  useEffect(() => {
    if (!active || !hasCfgBot) return;
    const handleBack = () => {
      closeBuiltinBotConfigRef.current();
      return true;
    };
    const unregisterOverlay = registerOverlayBackHandler(() => {
      handleBack();
    });
    const unregisterPanel = onRegisterBackHandler?.(handleBack);
    return () => {
      unregisterPanel?.();
      unregisterOverlay();
    };
  }, [active, hasCfgBot, onRegisterBackHandler]);

  const handleOpenPairing = async (targetDeviceId?: string) => {
    // Reuse existing pending code if it matches the same target and has > 15s remaining
    if (
      pendingPairing &&
      (pendingPairing.target?.deviceId ?? undefined) === targetDeviceId &&
      new Date(pendingPairing.expiresAt).getTime() - Date.now() > 15_000
    ) {
      setActiveModal({ kind: 'pairing' });
      return;
    }

    setPairingBusy(true);
    setError('');
    try {
      const created: CreatePairingCodeResponse = await api.createPairingCode(targetDeviceId);
      invalidate();
      setPendingPairing({
        id: created.id,
        code: created.code,
        expiresAt: created.expiresAt,
        includesCa: created.includesCa,
        target: created.target,
      });
      setNowMs(Date.now());
      setActiveModal({ kind: 'pairing' });
    } catch (err) {
      setError(errorMessage(err, t('生成配对码失败，请检查中心连接后重试', 'Failed to generate pairing code. Check center connectivity and try again.')));
    } finally {
      setPairingBusy(false);
    }
  };

  const handleRevokePendingPairing = async () => {
    if (!pendingPairing) return;
    const targetId = pendingPairing.id;
    setPendingPairing(null);
    setActiveModal(prev => (prev?.kind === 'pairing' ? null : prev));
    try {
      await api.revokePairingCode(targetId);
      invalidate();
      setPendingPairing(prev => prev?.id === targetId ? null : prev);
      setNotice(t('已作废待用配对码', 'Pending pairing code revoked'));
    } catch (err) {
      setError(errorMessage(err, t('作废配对码失败，请重试', 'Failed to revoke pairing code. Please retry.')));
    }
  };

  // Private CA certificate settings
  const openCaDrawer = () => {
    setCaFormError('');
    setCaFormNotice('');
    setActiveModal({ kind: 'ca' });
    void api
      .getPairingCa()
      .then(st => {
        setCaState(st);
        setCaDraft(st.ca ?? '');
      })
      .catch(err => setCaFormError(errorMessage(err, t('读取证书配置失败，请关闭重试', 'Failed to load certificate settings. Close and try again.'))));
  };

  const handleSaveCa = async (nextCa: string | null) => {
    setCaBusy(true);
    setCaFormError('');
    setCaFormNotice('');
    try {
      const updated = await api.putPairingCa(nextCa);
      setCaState(updated);
      setCaDraft(updated.ca ?? '');
      const msg = nextCa
        ? t('私有 CA 证书已保存，新生成的配对码将自动携带', 'Private CA certificate saved; new pairing codes will embed it automatically')
        : t('已清除私有 CA 证书', 'Private CA certificate cleared');
      setCaFormNotice(msg);
      setNotice(msg);
    } catch (err) {
      setCaFormError(
        errorMessage(err, t('保存证书失败，请检查 PEM 证书格式后重试', 'Failed to save certificate. Verify the PEM format and try again.')),
      );
    } finally {
      setCaBusy(false);
    }
  };

  // Device controls
  const handleSaveDeviceRename = async (device: CenterDevice) => {
    const trimmed = renameDraft.trim();
    if (!trimmed || renamingBusy) return;
    setRenamingBusy(true);
    setError('');
    try {
      const updated = await api.renameDevice(device.deviceId, trimmed);
      invalidate();
      setDevices(prev => prev.map(d => (d.deviceId === updated.deviceId ? { ...d, ...updated } : d)));
      setRenamingDeviceId(null);
    } catch (err) {
      setError(errorMessage(err, t('重命名设备失败，请重试', 'Failed to rename device. Please try again.')));
    } finally {
      setRenamingBusy(false);
    }
  };

  const handleToggleOAuthGrant = async (device: CenterDevice, nextEnabled: boolean) => {
    setOauthBusyId(device.deviceId);
    setError('');
    try {
      const updated = await api.setDeviceOAuthGrant(device.deviceId, nextEnabled);
      invalidate();
      setDevices(prev =>
        prev.map(d =>
          d.deviceId === device.deviceId
            ? { ...d, ...updated, oauthAdminEnabled: updated.oauthAdminEnabled ?? nextEnabled }
            : d,
        ),
      );
      setNotice(
        nextEnabled
          ? t(`已开启「${device.name}」的中心管理权限`, `Enabled center admin access for "${device.name}"`)
          : t(`已收回「${device.name}」的中心管理权限`, `Revoked center admin access for "${device.name}"`),
      );
    } catch (err) {
      setError(errorMessage(err, t('切换中心管理权限失败，请重试', 'Failed to update center admin access. Please try again.')));
    } finally {
      setOauthBusyId(null);
    }
  };

  const handleReadingSync = async () => {
    if (activeModal?.kind !== 'reading-sync' || readingSyncBusy) return;
    const { device, credentialVersion } = activeModal;
    setReadingSyncBusy(true);
    setError('');
    try {
      const { enabled } = await api.setDeviceReadingSync(device.deviceId, !device.readingSyncEnabled, credentialVersion);
      invalidate();
      setDevices(prev => prev.map(d => d.deviceId === device.deviceId && d.readingSyncCredentialVersion === credentialVersion
        ? { ...d, readingSyncEnabled: enabled } : d));
      setNotice(enabled
        ? t(`「${device.name}」已开启个人已读与分组同步`, `Personal read and group sync enabled for “${device.name}”`)
        : t(`「${device.name}」已关闭个人已读与分组同步`, `Personal read and group sync disabled for “${device.name}”`));
    } catch (err) {
      setError(err instanceof CenterApiError && err.status === 409
        ? t('设备信息已变更，请重新核对设备后再操作。', 'Device details changed. Check the device again before continuing.')
        : errorMessage(err, t('无法更新个人已读与分组同步', 'Could not update personal read and group sync.')));
      void runLoad();
    } finally {
      setReadingSyncBusy(false);
      setActiveModal(null);
    }
  };

  // Bot actions
  const handleCreateBot = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (activeModal?.kind !== 'create-bot') return;
    const { deviceId } = activeModal.device;
    if (pendingBotCreation(creations.read(), deviceId)) return;
    const attempt = botCreateAttempt(activeModal.device, new FormData(e.currentTarget), newRequestId());
    const { body, modelRef } = attempt;
    if (!body.role) {
      setActiveModal({ ...activeModal, error: t('请填写 Bot 名称后再创建', 'Enter a Bot name before creating') });
      return;
    }
    const sending: BotCreation = { status: 'sending', attempt };
    const generation = createGeneration.current;
    const current = () => generation === createGeneration.current &&
      readTabCache<DevicesCacheData>(cacheKey, 'devices')?.data.creations === creations;
    creations.replace(null, sending);
    let receipt: BotCreation | null;
    let correction: DevicesModal = null;
    try {
      receipt = botCreateReceipt(attempt, await api.createBot(deviceId, body));
    } catch (err) {
      receipt = botCreateReceipt(attempt, undefined, err);
      if (!receipt && current()) {
        const error = errorMessage(err, t('创建请求被拒绝，请检查名称与工作目录', 'Creation rejected. Check the name and working directory.'));
        correction = { ...activeModal, error };
      }
    }
    creations.replace(sending, receipt);
    setActiveModal(prev => prev === activeModal ? correction : prev);
    if (!receipt || !('bot' in receipt)) return;

    const { bot } = receipt;
    if (modelRef) {
      let result: BotCreation = { status: 'model-unconfirmed', bot };
      if (current()) {
        try {
          const cfg = await api.getBotModelConfig(deviceId, bot.botId);
          if (current()) {
            const patch = initialBotModelPatch(cfg, modelRef, t);
            if (patch) await api.putBotModelConfig(deviceId, bot.botId, patch);
            result = { status: 'created', bot };
          }
        } catch (err) {
          result.detail = errorMessage(err);
        }
      }
      creations.replace(receipt, result);
    }
    if (current()) void runLoad();
  };

  const handleBotMenuAction = async (
    bot: CenterBotRef,
    action: 'primary' | 'archive' | 'unarchive' | 'delete',
  ) => {
    setError('');
    try {
      if (action === 'primary') {
        await api.setPrimaryBot(bot.deviceId, bot.botId);
        setNotice(t(`已将「${bot.name}」设为主 Bot`, `Set "${bot.name}" as Primary Bot`));
      } else if (action === 'archive') {
        await api.archiveBot(bot.deviceId, bot.botId);
        setNotice(t(`已归档「${bot.name}」`, `Archived "${bot.name}"`));
      } else if (action === 'unarchive') {
        await api.unarchiveBot(bot.deviceId, bot.botId);
        setNotice(t(`已恢复「${bot.name}」`, `Restored "${bot.name}"`));
      } else {
        setDeleteBotError('');
        setActiveModal({ kind: 'delete-bot', bot });
        return;
      }
      await runLoad();
    } catch (err) {
      setError(errorMessage(err, t('操作 Bot 失败，请重试', 'Bot operation failed. Please try again.')));
    }
  };

  const handleConfirmDeleteBot = async () => {
    if (activeModal?.kind !== 'delete-bot') return;
    const target = activeModal.bot;
    setDeletingBot(true);
    setDeleteBotError('');
    try {
      await api.deleteBot(target.deviceId, target.botId);
      setActiveModal(null);
      setNotice(t(`已删除「${target.name}」`, `Deleted "${target.name}"`));
      await runLoad();
    } catch (err) {
      setDeleteBotError(errorMessage(err, t('删除 Bot 失败，请稍后重试', 'Failed to delete Bot. Please try again.')));
    } finally {
      setDeletingBot(false);
    }
  };

  // In-page Bot configuration sub-view
  const openBuiltinBotConfig = async (bot: CenterBotRef) => {
    const gen = ++botEditorGenRef.current;
    const read = modelReads.current.started;
    setActiveModal(null);
    setCfgBot(bot);
    setCfgTab('basic');
    setMemoryPolicySupported(false);
    setCfgProfileBusy(false);
    setCfgModelBusy(false);
    setTogglingCapId(null);
    setCfgInlineError('');
    setCfgInlineNotice('');
    const initName = bot.name;
    const initDesc = bot.description ?? '';
    const initCwd = bot.cwd ?? '';
    setCfgName(initName);
    setCfgDesc(initDesc);
    setCfgCwd(initCwd);
    setCfgCwdRev(bot.cwdRevision ?? 0);
    setSavedProfile({ name: initName, description: initDesc, cwd: initCwd });
    setCfgModel(null);
    setCfgCaps([]);
    setCfgLoading(true);
    try {
      const [modelCfg, cwdCfg, capsList] = await Promise.all([
        api.getBotModelConfig(bot.deviceId, bot.botId).catch(() => null),
        api.getBotCwd(bot.deviceId, bot.botId).catch(() => null),
        api.listBotCapabilities(bot.deviceId, bot.botId).catch(() => [] as BotCapabilityEntry[]),
      ]);
      if (gen !== botEditorGenRef.current) return;
      modelReads.current.editor = read;
      setCfgModel(modelCfg);
      if (cwdCfg) {
        const nextCwd = cwdCfg.value ?? '';
        setCfgCwd(nextCwd);
        setCfgCwdRev(cwdCfg.revision);
        setSavedProfile(prev => ({ ...prev, cwd: nextCwd }));
      }
      setCfgCaps(capsList);
    } catch (err) {
      if (gen !== botEditorGenRef.current) return;
      setCfgInlineError(errorMessage(err, t('读取 Bot 配置失败，请返回重试', 'Failed to load Bot settings. Return and try again.')));
    } finally {
      if (gen === botEditorGenRef.current) setCfgLoading(false);
    }
  };

  const handleSetBotModel = async (modelRef: string | null) => {
    if (!cfgBot || !cfgModel) return;
    const targetDeviceId = cfgBot.deviceId;
    const targetBotId = cfgBot.botId;
    const gen = botEditorGenRef.current;
    setCfgModelBusy(true);
    setCfgInlineError('');
    setCfgInlineNotice('');
    try {
      const updated = await api.putBotModelConfig(targetDeviceId, targetBotId, {
        expectedRevision: cfgModel.revision,
        value: applyBotModelOverridePatch(cfgModel.overrides, { modelRef }),
      });
      publishBotModelConfigChange({
        kind: 'bot',
        deviceId: targetDeviceId,
        botId: targetBotId,
        config: updated,
      });
      if (botEditorGenRef.current === gen) {
        modelReads.current.editor = modelReads.current.started;
        setCfgModel(updated);
        setCfgInlineNotice(
          modelRef
            ? t('已切换专属模型', 'Switched to dedicated model')
            : t('已设为跟随全局默认模型', 'Set to follow global default model'),
        );
      }
      await runLoad();
    } catch (err) {
      if (botEditorGenRef.current === gen) {
        setCfgInlineError(errorMessage(err, t('保存模型设置失败，请重试', 'Failed to save model settings. Please try again.')));
      }
    } finally {
      if (botEditorGenRef.current === gen) setCfgModelBusy(false);
    }
  };

  const handleDiscardProfileChanges = () => {
    setCfgName(savedProfile.name);
    setCfgDesc(savedProfile.description);
    setCfgCwd(savedProfile.cwd);
    setCfgInlineError('');
  };

  const handleSaveBotProfileAndCwd = async () => {
    if (!cfgBot) return;
    const targetDeviceId = cfgBot.deviceId;
    const targetBotId = cfgBot.botId;
    const targetBotKey = botKey(targetDeviceId, targetBotId);
    const gen = botEditorGenRef.current;
    const trimmedName = cfgName.trim() || cfgBot.name;
    const trimmedDesc = cfgDesc.trim();
    const trimmedCwd = cfgCwd.trim();
    const initialSavedCwd = savedProfile.cwd;
    const initialCwdRev = cfgCwdRev;

    setCfgProfileBusy(true);
    setCfgInlineError('');
    setCfgInlineNotice('');
    let profileSaved = false;
    try {
      await api.updateBot(targetDeviceId, targetBotId, {
        name: trimmedName,
        description: trimmedDesc,
      });
      profileSaved = true;
      let resolvedCwd = initialSavedCwd;
      if (trimmedCwd) {
        const nextCwd = await api.putBotCwd(targetDeviceId, targetBotId, {
          expectedRevision: initialCwdRev,
          value: trimmedCwd,
        });
        resolvedCwd = nextCwd.value ?? '';
        if (botEditorGenRef.current === gen) {
          setCfgCwd(resolvedCwd);
          setCfgCwdRev(nextCwd.revision);
        }
      }
      if (botEditorGenRef.current === gen) {
        setCfgName(trimmedName);
        setCfgDesc(trimmedDesc);
        setSavedProfile({ name: trimmedName, description: trimmedDesc, cwd: resolvedCwd });
        setCfgBot(prev =>
          prev && botKey(prev.deviceId, prev.botId) === targetBotKey
            ? { ...prev, name: trimmedName, description: trimmedDesc, cwd: resolvedCwd }
            : prev,
        );
        setCfgInlineNotice(t('基础信息与工作目录已保存', 'Profile and working directory saved'));
      }
      await runLoad();
    } catch (err) {
      if (profileSaved) void runLoad();
      if (botEditorGenRef.current === gen) {
        setCfgInlineError(
          errorMessage(err, t('保存基础信息或工作目录失败，请核对后重试', 'Failed to save profile or working directory. Check the inputs and try again.')),
        );
      }
    } finally {
      if (botEditorGenRef.current === gen) {
        setCfgProfileBusy(false);
      }
    }
  };

  const reloadBotCaps = useCallback(
    async (deviceId: string, botId: string) => {
      const gen = botEditorGenRef.current;
      try {
        const capsList = await api.listBotCapabilities(deviceId, botId);
        if (botEditorGenRef.current === gen) {
          setCfgCaps(capsList);
        }
      } catch {
        // Keep current capability rows if background reload fails transiently.
      }
    },
    [api],
  );

  const handleToggleBotCap = async (entry: BotCapabilityEntry, nextEnabled: boolean) => {
    if (!cfgBot) return;
    const targetDeviceId = cfgBot.deviceId;
    const targetBotId = cfgBot.botId;
    const gen = botEditorGenRef.current;
    setTogglingCapId(entry.installation.installationId);
    setCfgInlineError('');
    try {
      const updated = await api.putBotCapability(
        targetDeviceId,
        targetBotId,
        entry.installation.installationId,
        {
          expectedRevision: entry.config.revision,
          enabled: nextEnabled,
          overrides: entry.config.overrides,
        },
      );
      if (botEditorGenRef.current === gen) {
        if (isMemoryPluginPackageId(entry.installation.packageId)) {
          await reloadBotCaps(targetDeviceId, targetBotId);
        } else {
          setCfgCaps(prev =>
            prev.map(item =>
              item.installation.installationId === entry.installation.installationId
                ? { ...item, config: updated }
                : item,
            ),
          );
        }
      }
    } catch (err) {
      if (botEditorGenRef.current === gen) {
        setCfgInlineError(errorMessage(err, t('切换能力授权失败，请重试', 'Failed to update capability authorization. Please retry.')));
      }
    } finally {
      if (botEditorGenRef.current === gen) setTogglingCapId(null);
    }
  };

  const globalDefaultName = useMemo(() => {
    if (!picker?.defaultModel) return t('未设置', 'Not set');
    const found = picker.models.find(m => m.modelRef === picker.defaultModel);
    return found?.name || picker.defaultModel;
  }, [picker, t]);

  const sortedPickerModels = useMemo(() => {
    if (!picker) return [];
    const starred = new Set(picker.starredModels);
    return [...picker.models].sort((a, b) => (starred.has(a.modelRef) ? 0 : 1) - (starred.has(b.modelRef) ? 0 : 1));
  }, [picker]);

  const activeBotsByDevice = useMemo(() => {
    const map = new Map<string, CenterBotRef[]>();
    for (const b of bots) {
      if (b.archivedAt) continue;
      const list = map.get(b.deviceId) ?? [];
      list.push(b);
      map.set(b.deviceId, list);
    }
    return map;
  }, [bots]);

  const archivedBots = useMemo(() => bots.filter(b => Boolean(b.archivedAt)), [bots]);

  const visibleDevices = useMemo(() => {
    const query = directoryQuery.trim().toLowerCase();
    const matches = (value?: string) => value?.toLowerCase().includes(query);
    return devices.flatMap(device => {
      const allBots = activeBotsByDevice.get(device.deviceId) ?? [];
      const showAll = !query || matches(device.name) || matches(device.deviceId);
      const devBots = showAll
        ? allBots
        : allBots.filter(bot => matches(bot.name) || matches(bot.botId) || matches(bot.description));
      // Keep an open rename editor reachable even when the query no longer matches.
      if (!showAll && !devBots.length && device.deviceId !== renamingDeviceId) return [];
      return [{ device, devBots, totalBots: allBots.length }];
    });
  }, [activeBotsByDevice, devices, directoryQuery, renamingDeviceId]);

  const botModelDisplay = (bot: CenterBotRef): { label: string; unset: boolean } => {
    if (bot.resolvedModel) {
      return {
        label: bot.resolvedModel.effectiveModelName || t('未配置模型', 'Model not set'),
        unset: !bot.resolvedModel.effectiveModelName || bot.resolvedModel.source === 'unset',
      };
    }
    if (bot.modelRef) {
      const found = picker?.models.find(m => m.modelRef === bot.modelRef);
      return { label: found?.name || bot.modelRef, unset: false };
    }
    if (picker?.defaultModel) {
      return { label: t(`默认 (${globalDefaultName})`, `Default (${globalDefaultName})`), unset: false };
    }
    return { label: t('未配置模型', 'Model not set'), unset: true };
  };

  if (!hasLoaded && !initialError) {
    return (
      <div className="ca-form-stack">
        <CaToolbarSkeleton leftWidth={168} rightWidth={152} />
        <CaSectionSkeleton rows={2} headWidth={144} trailingWidth={136} label={t('正在加载设备与 Bot…', 'Loading devices and Bots…')} />
        <CaSectionSkeleton rows={2} headWidth={132} trailingWidth={136} />
      </div>
    );
  }

  if (!hasLoaded && initialError) {
    return <CaLoadError message={initialError} retry={runLoad} />;
  }

  const activeBotCount = bots.length - archivedBots.length;
  const showDirectorySearch = devices.length >= 4 || activeBotCount >= 8 || Boolean(directoryQuery);
  const searchLabel = t('搜索设备或 Bot', 'Search devices or Bots');

  const renderBotConfigSubView = () => {
    if (!cfgBot) return null;

    const directoryBot = bots.find(b => b.deviceId === cfgBot.deviceId && b.botId === cfgBot.botId);
    const liveBot = directoryBot ?? cfgBot;
    const ownerDevice = devices.find(d => d.deviceId === liveBot.deviceId);
    const botOnline = Boolean(liveBot.online ?? ownerDevice?.online);
    const followsGlobalModel = cfgModel !== null && cfgModel.overrides.modelRef === undefined;
    const modelName = (ref?: string | null) => ref && (picker?.models.find(m => m.modelRef === ref)?.name || ref);
    const read = modelReads.current;
    const refs = cfgModel && currentBotModelRefs(cfgModel, read.directory > read.editor ? directoryBot : undefined,
      read.picker > read.editor && (read.picker === read.directory || directoryBot?.resolvedModel?.source !== 'center_default')
        ? picker?.defaultModel : undefined);
    const currentEffectiveModel = refs
      ? modelName(refs.effective) || t('未配置模型', 'Model not set')
      : botModelDisplay(liveBot).label;
    const cfgDefaultName = refs ? modelName(refs.global) || t('未设置', 'Not set') : globalDefaultName;
    const profileDirty =
      cfgName !== savedProfile.name ||
      cfgDesc !== savedProfile.description ||
      cfgCwd !== savedProfile.cwd;
    const cfgLearning = policy.status;
    const jobActive = cfgLearning?.activeJob?.status === 'running' || cfgLearning?.activeJob?.status === 'queued';

    return (
      <div className="ca-form-stack">
        <div className="ca-inline-row">
          <button
            type="button"
            className="ca-btn ca-btn-ghost ca-btn-sm"
            onClick={closeBuiltinBotConfig}
          >
            <ArrowLeft size={14} aria-hidden="true" />
            <span>{t('返回设备列表', 'Back to Devices')}</span>
          </button>
        </div>
        <header className="ca-inline-row">
          <BotAvatarImage bot={liveBot} />
          <div className="ca-row-main">
            <div className="ca-row-title">
              <h1 className="ca-page-title">{liveBot.name || liveBot.botId}</h1>
              {liveBot.isPrimary && <span className="ca-pill ca-pill-info">{t('主 Bot', 'Primary')}</span>}
              {!botOnline && <span className="ca-pill ca-pill-warn">{t('离线', 'Offline')}</span>}
            </div>
            <div className="ca-row-sub">
              {`${ownerDevice?.name || liveBot.deviceName || liveBot.deviceId} · ${currentEffectiveModel}`}
            </div>
          </div>
        </header>
        <div>
          <CaSegmented
            ariaLabel={t('Bot 配置分区', 'Bot configuration sections')}
            value={cfgTab}
            options={[
              { value: 'basic', label: t('模型与基础信息', 'Model & Profile') },
              { value: 'caps', label: t('技能与扩展', 'Skills & Extensions') },
              { value: 'learning', label: t('自主学习', 'Self-Learning') },
            ]}
            onChange={setCfgTab}
          />
        </div>

        {cfgInlineError && <CaNotice tone="danger">{cfgInlineError}</CaNotice>}
        {cfgInlineNotice && <CaNotice tone="ok">{cfgInlineNotice}</CaNotice>}

        {cfgLoading ? (
          <CaSectionSkeleton rows={3} headWidth={140} trailingWidth={88} label={t('正在加载 Bot 配置…', 'Loading Bot settings…')} />
        ) : (
          <>
            {cfgTab === 'basic' && (
              <>
                <section className="ca-section">
                  <div className="ca-section-head">
                    <h3 className="ca-section-title">{t('模型配置', 'Model selection')}</h3>
                    <span className="ca-muted">
                      {!cfgModel ? t('模型配置未加载', 'Model settings unavailable')
                        : cfgModelBusy ? t('保存中…', 'Saving…') : t('点击即保存', 'Saves immediately')}
                    </span>
                  </div>
                  <div className="ca-section-body">
                    <div className="ca-model-list ca-model-list-sm">
                      <button
                        type="button"
                        className={`ca-model-option ${followsGlobalModel ? 'is-selected' : ''}`}
                        aria-pressed={followsGlobalModel}
                        disabled={cfgModelBusy || !cfgModel}
                        onClick={() => void handleSetBotModel(null)}
                      >
                        <span>{t(`跟随全局默认（${cfgDefaultName}）`, `Follow global default (${cfgDefaultName})`)}</span>
                        {followsGlobalModel && <Check size={14} aria-hidden="true" />}
                      </button>
                      {sortedPickerModels.map(m => {
                        const selected = cfgModel?.overrides.modelRef === m.modelRef;
                        return (
                          <button
                            key={m.modelRef}
                            type="button"
                            className={`ca-model-option ${selected ? 'is-selected' : ''}`}
                            aria-pressed={selected}
                            disabled={cfgModelBusy || !cfgModel}
                            onClick={() => void handleSetBotModel(m.modelRef)}
                          >
                            <span className="ca-model-option-main">
                              <span>{m.name}</span>
                              <span className="ca-muted ca-mono">{m.modelRef}</span>
                            </span>
                            {selected && <Check size={14} aria-hidden="true" />}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </section>

                <section className="ca-section">
                  <div className="ca-section-head">
                    <h3 className="ca-section-title">{t('基础信息与工作目录', 'Profile & working directory')}</h3>
                  </div>
                  <div className="ca-section-body ca-form-stack">
                    <div className="ca-grid-2">
                      <div className="ca-field">
                        <label className="ca-field-label" htmlFor={`${idPrefix}-bot-name`}>{t('Bot 名称', 'Bot Name')}</label>
                        <input
                          id={`${idPrefix}-bot-name`}
                          type="text"
                          className="ca-input"
                          disabled={cfgProfileBusy}
                          value={cfgName}
                          onChange={e => setCfgName(e.target.value)}
                        />
                      </div>
                      <div className="ca-field">
                        <label className="ca-field-label" htmlFor={`${idPrefix}-bot-desc`}>{t('简介', 'Description')}</label>
                        <input
                          id={`${idPrefix}-bot-desc`}
                          type="text"
                          className="ca-input"
                          disabled={cfgProfileBusy}
                          value={cfgDesc}
                          onChange={e => setCfgDesc(e.target.value)}
                        />
                      </div>
                    </div>

                    <div className="ca-field">
                      <label className="ca-field-label" htmlFor={`${idPrefix}-bot-cwd`}>
                        {t('工作目录', 'Working directory')}
                      </label>
                      <input
                        id={`${idPrefix}-bot-cwd`}
                        aria-describedby={`${idPrefix}-bot-cwd-help`}
                        type="text"
                        className="ca-input ca-mono"
                        disabled={cfgProfileBusy}
                        placeholder="/path/to/workspace"
                        value={cfgCwd}
                        onChange={e => setCfgCwd(e.target.value)}
                      />
                      <p className="ca-field-help" id={`${idPrefix}-bot-cwd-help`}>
                        {t('设备离线时也能保存到中心，设备上线后自动同步。', 'Save to Center while the device is offline. Changes sync when it reconnects.')}
                      </p>
                    </div>

                    <div className="ca-form-actions">
                      <button
                        type="button"
                        className="ca-btn ca-btn-sm"
                        disabled={cfgProfileBusy || !profileDirty}
                        onClick={handleDiscardProfileChanges}
                      >
                        {t('还原更改', 'Discard changes')}
                      </button>
                      <button
                        type="button"
                        className="ca-btn ca-btn-primary ca-btn-sm"
                        disabled={cfgProfileBusy || !profileDirty}
                        onClick={() => void handleSaveBotProfileAndCwd()}
                      >
                        <LabelStack
                          active={cfgProfileBusy ? t('保存中…', 'Saving…') : t('保存信息与目录', 'Save Profile & CWD')}
                          labels={[t('保存信息与目录', 'Save Profile & CWD'), t('保存中…', 'Saving…')]}
                        />
                      </button>
                    </div>
                  </div>
                </section>
              </>
            )}

            {cfgTab === 'caps' && (
              <>
                <BotMemorySection
                  key={botKey(cfgBot.deviceId, cfgBot.botId)}
                  api={api}
                  deviceId={cfgBot.deviceId}
                  botId={cfgBot.botId}
                  variant="center"
                  onSupportChange={setMemoryPolicySupported}
                  onChanged={() => {
                    void reloadBotCaps(cfgBot.deviceId, cfgBot.botId);
                  }}
                />
                <section className="ca-section">
                  <div className="ca-section-head">
                    <h3 className="ca-section-title">{t('技能与扩展授权', 'Skills & extensions')}</h3>
                  </div>
                  <div className="ca-list">
                    {(() => {
                      const visibleCfgCaps = memoryPolicySupported
                        ? cfgCaps.filter(entry => !isMemoryPluginPackageId(entry.installation.packageId))
                        : cfgCaps;
                      if (visibleCfgCaps.length === 0) {
                        return (
                          <div className="ca-empty">
                            {t('中心暂无已安装的技能或工具扩展', 'No skills or extensions installed in center yet')}
                          </div>
                        );
                      }
                      return visibleCfgCaps.map(entry => (
                        <div key={entry.installation.installationId} className="ca-row">
                          <div className="ca-row-main">
                            <div className="ca-row-title">
                              <span>{entry.installation.displayName}</span>
                              <span className="ca-pill ca-pill-muted">{entry.installation.kind}</span>
                            </div>
                            <div className="ca-row-sub">{entry.installation.packageId}</div>
                          </div>
                          <div className="ca-row-actions">
                            <CaSwitch
                              checked={entry.config.enabled}
                              disabled={togglingCapId === entry.installation.installationId}
                              label={t(`为 ${liveBot.name} 启用 ${entry.installation.displayName}`, `Enable ${entry.installation.displayName} for ${liveBot.name}`)}
                              onChange={next => void handleToggleBotCap(entry, next)}
                            />
                          </div>
                        </div>
                      ));
                    })()}
                  </div>
                </section>
              </>
            )}

            {cfgTab === 'learning' && (
              <>
                {policy.error && (
                  <CaNotice tone="danger" action={
                    <button type="button" className="ca-btn ca-btn-sm" disabled={!!policy.busy} onClick={() => void policy.refresh()}>
                      <RefreshCw size={13} aria-hidden="true" />
                      <span>{t('重试', 'Retry')}</span>
                    </button>
                  }>
                    {policy.error}
                  </CaNotice>
                )}
                {!cfgLearning && !policy.error && (
                  <CaSectionSkeleton rows={2} headWidth={140} trailingWidth={88} label={t('正在加载学习状态…', 'Loading learning status…')} />
                )}
                {cfgLearning && (
                  <section className="ca-section">
                    <div className="ca-section-head">
                      <div>
                        <h3 className="ca-section-title">{t('自动反思', 'Automatic reflection')}</h3>
                        <div className="ca-muted">
                          {t('Bot 空闲时自动复盘记忆并提炼技能', 'Review memories and extract skills when the Bot is idle')}
                        </div>
                      </div>
                      <CaSwitch
                        checked={cfgLearning.settings.review.enabled !== false}
                        disabled={!!policy.busy || policy.conflict}
                        label={t('自动反思', 'Automatic reflection')}
                        onChange={next => void policy.toggleReview(next)}
                      />
                    </div>
                    <div className="ca-section-body ca-form-stack">
                      <div className="ca-inline-row ca-wrap">
                        <button
                          type="button"
                          className="ca-btn ca-btn-primary ca-btn-sm"
                          disabled={!!policy.busy || jobActive}
                          onClick={() => void policy.trigger('review')}
                        >
                          {t('立即复盘', 'Review Now')}
                        </button>
                        <button
                          type="button"
                          className="ca-btn ca-btn-sm"
                          disabled={!!policy.busy || jobActive}
                          onClick={() => void policy.trigger('curate')}
                        >
                          {t('整理记忆与技能', 'Curate Memory & Skills')}
                        </button>
                        {cfgLearning.lastJob && (
                          <span className="ca-muted">
                            {t(`最近任务：${cfgLearning.lastJob.mode} · ${cfgLearning.lastJob.status}`, `Last job: ${cfgLearning.lastJob.mode} · ${cfgLearning.lastJob.status}`)}
                          </span>
                        )}
                      </div>

                      {cfgLearning.activeJob && (
                        <div className="ca-cred-box ca-inline-between ca-wrap">
                          <div className="ca-inline-row">
                            <span className="ca-pill ca-pill-info">{cfgLearning.activeJob.status}</span>
                            <span className="ca-muted">
                              {t(`进行中任务：${cfgLearning.activeJob.mode} (${cfgLearning.activeJob.jobId.slice(0, 8)})`, `Active job: ${cfgLearning.activeJob.mode} (${cfgLearning.activeJob.jobId.slice(0, 8)})`)}
                            </span>
                          </div>
                          {jobActive && (
                            <button
                              type="button"
                              className="ca-btn ca-btn-danger ca-btn-sm"
                              disabled={!!policy.busy}
                              onClick={() => void policy.cancel()}
                            >
                              {t('取消学习任务', 'Cancel job')}
                            </button>
                          )}
                        </div>
                      )}

                      <CaDisclosure title={policy.conflict
                        ? t('高级学习 · 配置冲突', 'Advanced learning · Conflict')
                        : policy.dirty
                          ? t('高级学习 · 未保存', 'Advanced learning · Unsaved')
                          : t('高级学习', 'Advanced learning')}>
                        <LearningPolicyFields policy={policy} variant="center" disabled={!!policy.busy} />
                      </CaDisclosure>
                    </div>
                  </section>
                )}
              </>
            )}
          </>
        )}
      </div>
    );
  };

  const configureBot = (bot: CenterBotRef) => {
    if (onConfigureBot) onConfigureBot(bot.deviceId, bot.botId);
    else void openBuiltinBotConfig(bot);
  };

  const renderCreateNotice = (record: BotCreation) => {
    if ('attempt' in record) {
      const { device, body } = record.attempt;
      if (record.status === 'sending') {
        if (activeModal?.kind === 'create-bot' && activeModal.device.deviceId === device.deviceId) return null;
        return <CaNotice key={body.requestId}>{t(`正在创建「${body.role}」…`, `Creating "${body.role}"…`)}</CaNotice>;
      }
      return (
        <CaNotice key={body.requestId} tone="warn" action={
          <>
            <button type="button" className="ca-btn ca-btn-sm" disabled={refreshing} onClick={() => void runLoad()}>
              {t('刷新设备列表', 'Refresh devices')}
            </button>
            <button type="button" className="ca-btn ca-btn-danger ca-btn-sm" onClick={() => setActiveModal({ kind: 'abandon-create', record })}>
              {t('放弃原请求', 'Discard request')}
            </button>
          </>
        }>
          <span role="alert">{t(`「${device.name}」上「${body.role}」可能已创建，请先检查列表。`,
            `"${body.role}" may already exist on "${device.name}". Check the list first.`)}</span>
        </CaNotice>
      );
    }
    const { bot } = record;
    const key = botKey(bot.deviceId, bot.botId);
    if (record.status === 'setting-model') {
      return <CaNotice key={key}>{t(`Bot「${bot.name}」已创建，正在设置模型…`, `Bot "${bot.name}" created. Setting the model…`)}</CaNotice>;
    }
    const incomplete = record.status === 'model-unconfirmed';
    const currentBot = bots.find(b => b.deviceId === bot.deviceId && b.botId === bot.botId) ?? bot;
    return (
      <CaNotice key={key} tone={incomplete ? 'warn' : 'ok'} action={
        <>
          {incomplete ? (
            <button type="button" className="ca-btn ca-btn-sm" onClick={() => configureBot(currentBot)}>
              {t('去配置', 'Configure Bot')}
            </button>
          ) : (
            <button type="button" className="ca-btn ca-btn-sm" disabled={refreshing} onClick={() => void runLoad()}>
              {t('刷新列表', 'Refresh list')}
            </button>
          )}
          <button type="button" className="ca-btn ca-btn-ghost ca-btn-icon" aria-label={t('关闭提示', 'Dismiss')} onClick={() => creations.replace(record, null)}>
            <X size={14} aria-hidden="true" />
          </button>
        </>
      }>
        <span role="status">{incomplete
          ? t(`「${currentBot.name}」已创建，模型设置待核对。`, `Created "${currentBot.name}". Check its model settings.`)
          : t(`已创建 Bot「${bot.name}」`, `Created Bot "${bot.name}"`)}</span>
        {record.detail && <div className="ca-muted">{record.detail}</div>}
      </CaNotice>
    );
  };

  const renderDevicesOverview = () => (
    <>
      {createRecords.map(renderCreateNotice)}
      {/* Active unredeemed pairing code bar (closing modal does not revoke it) */}
      {pendingPairing && (
        <div className="smooth-expand-mount">
          <CaNotice
            tone="info"
            action={
              <>
                <button
                  type="button"
                  className="ca-btn ca-btn-sm"
                  onClick={() => setActiveModal({ kind: 'pairing' })}
                >
                  {t('查看二维码', 'View QR Code')}
                </button>
                <CopyButton value={pendingPairing.code} label={t('复制配对码', 'Copy Code')} />
                <button
                  type="button"
                  className="ca-btn ca-btn-danger ca-btn-sm"
                  onClick={() => void handleRevokePendingPairing()}
                >
                  {t('作废配对码', 'Revoke Code')}
                </button>
              </>
            }
          >
            <span className="ca-num">
              {pendingPairing.target
                ? t(`设备「${pendingPairing.target.name}」待重绑配对码生效中（剩余 ${formatCountdown(pendingPairing.expiresAt, nowMs)}）`, `Re-pairing code active for "${pendingPairing.target.name}" (${formatCountdown(pendingPairing.expiresAt, nowMs)} left)`)
                : t(`新设备待绑定配对码生效中（剩余 ${formatCountdown(pendingPairing.expiresAt, nowMs)}）`, `New device pairing code active (${formatCountdown(pendingPairing.expiresAt, nowMs)} left)`)}
            </span>
          </CaNotice>
        </div>
      )}

      <div className="ca-toolbar">
        <div className="ca-inline-row">
          <h1 className="ca-page-title">{t(`设备 (${devices.length})`, `Devices (${devices.length})`)}</h1>
          <span className="ca-muted">{t(`${activeBotCount} 个活跃 Bot`, `${activeBotCount} active ${activeBotCount === 1 ? 'Bot' : 'Bots'}`)}</span>
        </div>
        {showDirectorySearch && (
          <div className="ca-device-search">
            <Search size={18} className="ca-device-search-icon" aria-hidden="true" />
            <input
              ref={directorySearchRef}
              type="search"
              className="ca-input"
              aria-label={searchLabel}
              placeholder={searchLabel}
              value={directoryQuery}
              onChange={e => setDirectoryQuery(e.target.value)}
              onKeyDown={e => {
                if (e.key !== 'Escape' || !directoryQuery || e.nativeEvent.isComposing || e.keyCode === 229) return;
                e.preventDefault();
                e.stopPropagation();
                setDirectoryQuery('');
              }}
            />
            {directoryQuery && (
              <button
                type="button"
                className="ca-btn ca-btn-ghost ca-btn-icon"
                aria-label={t('清空搜索', 'Clear search')}
                onClick={() => {
                  setDirectoryQuery('');
                  directorySearchRef.current?.focus();
                }}
              >
                <X size={18} aria-hidden="true" />
              </button>
            )}
          </div>
        )}
        <div className="ca-toolbar-group">
          <button
            type="button"
            className="ca-btn ca-btn-primary ca-btn-sm"
            disabled={pairingBusy}
            onClick={() => void handleOpenPairing()}
          >
            <QrCode size={14} aria-hidden="true" />
            <LabelStack
              active={pairingBusy ? t('生成中…', 'Generating…') : t('配对设备', 'Pair Device')}
              labels={[t('配对设备', 'Pair Device'), t('生成中…', 'Generating…')]}
            />
          </button>
          <button type="button" className="ca-btn ca-btn-ghost ca-btn-sm" onClick={openCaDrawer}>
            {t('私有 CA 证书', 'Private CA')}
          </button>
        </div>
      </div>

      {/* Devices list with Live Readiness Row headers and flat Bot rows directly beneath */}
      {devices.length === 0 ? (
        <section className="ca-section">
          <div className="ca-empty">
            {t('尚未绑定设备。选择「配对设备」生成配对码，连接桌面或手机客户端。', 'No devices yet. Select “Pair Device” to connect a desktop or mobile client.')}
          </div>
        </section>
      ) : visibleDevices.length === 0 ? (
        <div className="ca-empty" role="status">
          {t('没有匹配的设备或活跃 Bot。请更换关键词或清空搜索。', 'No matching devices or active Bots. Try another search or clear it.')}
        </div>
      ) : (
        visibleDevices.map(({ device, devBots, totalBots }) => {
          const isRenaming = renamingDeviceId === device.deviceId;
          const oauthEnabled = device.oauthAdminEnabled !== false;
          const credentialVersion = device.readingSyncCredentialVersion;
          const runtime = runtimeByDevice[device.deviceId];
          const runtimeSummary = runtime ? formatRuntimeSummary(runtime, t) : null;
          const statusParts = [
            device.online ? t('在线', 'Online') : t('离线', 'Offline'),
            device.platform && platformLabel(device.platform, t),
            devBots.length === totalBots
              ? t(`${totalBots} 个 Bot`, `${totalBots} ${totalBots === 1 ? 'Bot' : 'Bots'}`)
              : t(`显示 ${devBots.length} / ${totalBots} 个 Bot`, `Showing ${devBots.length} of ${totalBots} ${totalBots === 1 ? 'Bot' : 'Bots'}`),
          ];
          if (runtimeSummary && !runtimeSummary.showPill && runtime?.status !== 'applied') {
            statusParts.push(runtimeSummary.text);
          }
          if (!oauthEnabled) {
            statusParts.push(t('中心管理已关闭', 'Admin access off'));
          }
          if (device.readingSyncEnabled) statusParts.push(t('个人已读与分组同步已开启', 'Personal read and group sync on'));

          return (
            <section key={device.deviceId} className="ca-section ca-device">
              <div className="ca-section-head">
                <div className="ca-row-main ca-device-head-main">
                  <div className="ca-row-title">
                    {isRenaming ? (
                      <div className="ca-inline-row ca-rename-row">
                        <input
                          type="text"
                          className="ca-input ca-input-compact"
                          aria-label={t('设备名称', 'Device name')}
                          disabled={renamingBusy}
                          value={renameDraft}
                          onChange={e => setRenameDraft(e.target.value)}
                          onKeyDown={e => {
                            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              void handleSaveDeviceRename(device);
                            } else if (e.key === 'Escape' && !renamingBusy) {
                              e.preventDefault();
                              setRenamingDeviceId(null);
                            }
                          }}
                          autoFocus
                        />
                        <button
                          type="button"
                          className="ca-btn ca-btn-ghost ca-btn-icon"
                          disabled={renamingBusy || !renameDraft.trim()}
                          onClick={() => void handleSaveDeviceRename(device)}
                          aria-label={t('保存名称', 'Save name')}
                        >
                          <Check size={14} aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          className="ca-btn ca-btn-ghost ca-btn-icon"
                          disabled={renamingBusy}
                          onClick={() => setRenamingDeviceId(null)}
                          aria-label={t('取消', 'Cancel')}
                        >
                          <X size={14} aria-hidden="true" />
                        </button>
                      </div>
                    ) : (
                      <>
                        <h2 className="ca-section-title" title={device.name || device.deviceId}>{device.name || device.deviceId}</h2>
                        <button
                          type="button"
                          className="ca-btn ca-btn-ghost ca-btn-icon"
                          aria-label={t(`重命名设备 ${device.name}`, `Rename device ${device.name}`)}
                          onClick={() => {
                            setRenamingDeviceId(device.deviceId);
                            setRenameDraft(device.name);
                          }}
                        >
                          <Pencil size={13} aria-hidden="true" />
                        </button>
                      </>
                    )}
                    {runtimeSummary?.showPill && (
                      <span
                        className={`ca-pill ca-pill-${runtimeSummary.pillTone}`}
                        title={runtimeSummary.detailTitle}
                      >
                        {runtimeSummary.text}
                      </span>
                    )}
                  </div>
                  <div className="ca-row-sub">{statusParts.filter(Boolean).join(' · ')}</div>
                  {runtimeSummary?.detailTitle && <div className="ca-error-text">{runtimeSummary.detailTitle}</div>}
                </div>

                <div className="ca-row-actions">
                  <button
                    type="button"
                    className="ca-btn ca-btn-sm"
                    disabled={pendingBotCreation(createRecords, device.deviceId)}
                    onClick={() => setActiveModal({ kind: 'create-bot', device })}
                  >
                    <Plus size={13} aria-hidden="true" />
                    <span>{t('新建 Bot', 'New Bot')}</span>
                  </button>
                  <ActionMenu
                    label={t(`设备 ${device.name || device.deviceId} 的更多操作`, `More actions for device ${device.name || device.deviceId}`)}
                    items={[
                      {
                        label: t('重新扫码绑定', 'Re-pair via QR'),
                        onSelect: () => void handleOpenPairing(device.deviceId),
                      },
                      {
                        label: oauthEnabled
                          ? t('关闭中心管理权限', 'Disable center admin access')
                          : t('开启中心管理权限', 'Enable center admin access'),
                        disabled: oauthBusyId === device.deviceId,
                        onSelect: () => void handleToggleOAuthGrant(device, !oauthEnabled),
                      },
                      ...(credentialVersion && typeof device.readingSyncEnabled === 'boolean' ? [{
                        label: device.readingSyncEnabled
                          ? t('关闭个人已读与分组同步', 'Disable personal read and group sync')
                          : t('开启个人已读与分组同步', 'Enable personal read and group sync'),
                        onSelect: () => setActiveModal({ kind: 'reading-sync', device, credentialVersion }),
                      }] : []),
                      {
                        label: t('移除设备', 'Remove device'),
                        danger: true,
                        onSelect: () => setActiveModal({ kind: 'remove-device', device }),
                      },
                    ]}
                  />
                </div>
              </div>

              {/* Flat hairline Bot rows directly beneath the device header */}
              <div className="ca-list">
                {devBots.length === 0 ? (
                  <div className="ca-empty">
                    {totalBots > 0
                      ? t('此设备没有匹配的 Bot。', 'No matching Bots on this device.')
                      : t('此设备暂无 Bot，点击上方「新建 Bot」创建', 'No Bots on this device yet. Click "New Bot" above to create one.')}
                  </div>
                ) : (
                  devBots.map(bot => {
                    const modelDisp = botModelDisplay(bot);
                    const secondaryLine = modelDisp.unset
                      ? bot.description || t('请在配置中选择模型', 'Select a model in Configure')
                      : bot.description
                        ? `${modelDisp.label} · ${bot.description}`
                        : modelDisp.label;
                    return (
                      <div key={bot.botId} className="ca-row">
                        <div className="ca-row-main ca-bot-identity">
                          <BotAvatarImage bot={bot} />
                          <div>
                            <div className="ca-row-title">
                              <span className="ca-bot-name" title={bot.name || bot.botId}>{bot.name || bot.botId}</span>
                              {bot.isPrimary && <span className="ca-pill ca-pill-info">{t('主 Bot', 'Primary')}</span>}
                              {modelDisp.unset && <span className="ca-pill ca-pill-warn">{modelDisp.label}</span>}
                            </div>
                            <div className="ca-row-sub" title={secondaryLine}>{secondaryLine}</div>
                          </div>
                        </div>
                        <div className="ca-row-actions">
                          <button
                            type="button"
                            className="ca-btn ca-btn-ghost ca-btn-sm"
                            aria-label={t(`配置 ${bot.name || bot.botId}`, `Configure ${bot.name || bot.botId}`)}
                            onClick={() => configureBot(bot)}
                          >
                            {t('配置', 'Configure')}
                          </button>
                          <ActionMenu
                            label={t(`Bot ${bot.name || bot.botId} 的更多操作`, `More actions for Bot ${bot.name || bot.botId}`)}
                            items={[
                              {
                                label: t('设为主 Bot', 'Set as Primary Bot'),
                                disabled: Boolean(bot.isPrimary),
                                onSelect: () => void handleBotMenuAction(bot, 'primary'),
                              },
                              {
                                label: t('归档 Bot', 'Archive Bot'),
                                onSelect: () => void handleBotMenuAction(bot, 'archive'),
                              },
                              {
                                label: t('删除 Bot', 'Delete Bot'),
                                danger: true,
                                onSelect: () => void handleBotMenuAction(bot, 'delete'),
                              },
                            ]}
                          />
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
              <CaDisclosure title={t('设备标识与配置同步', 'Device ID & sync')}>
                <div className="ca-muted ca-mono">{device.deviceId}</div>
                {runtime && (
                  <div className="ca-muted">
                    {runtime.status === 'applied' && !runtimeSummary?.showPill
                      ? runtimeSummary?.text
                      : t(`当前版本：${runtime.appliedRevision ?? '—'} · 目标版本：${runtime.desiredRevision}`, `Applied: ${runtime.appliedRevision ?? '—'} · Desired: ${runtime.desiredRevision}`)}
                  </div>
                )}
              </CaDisclosure>
            </section>
          );
        })
      )}

      {/* Archived bots tucked cleanly in a disclosure with flat hairline rows */}
      {archivedBots.length > 0 && (
        <div className="ca-section-gap">
          <CaDisclosure title={t(`已归档 Bot (${archivedBots.length})`, `Archived Bots (${archivedBots.length})`)}>
            <div className="ca-list">
              {archivedBots.map(bot => (
                <div key={`${bot.deviceId}-${bot.botId}`} className="ca-row">
                  <div className="ca-row-main">
                    <div className="ca-row-title">
                      <Archive size={14} aria-hidden="true" />
                      <span>{bot.name}</span>
                    </div>
                    <div className="ca-row-sub">{bot.deviceName || bot.deviceId}</div>
                  </div>
                  <div className="ca-row-actions">
                    <button
                      type="button"
                      className="ca-btn ca-btn-sm"
                      onClick={() => void handleBotMenuAction(bot, 'unarchive')}
                    >
                      {t('恢复 Bot', 'Restore')}
                    </button>
                    <button
                      type="button"
                      className="ca-btn ca-btn-danger ca-btn-sm"
                      onClick={() => void handleBotMenuAction(bot, 'delete')}
                    >
                      {t('删除 Bot', 'Delete')}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </CaDisclosure>
        </div>
      )}
    </>
  );

  const createModal = activeModal?.kind === 'create-bot' ? activeModal : null;
  const createBotBusy = Boolean(createModal && pendingBotCreation(createRecords, createModal.device.deviceId));
  const syncDevice = activeModal?.kind === 'reading-sync' ? activeModal.device : null;
  const deviceToRemove = activeModal?.kind === 'remove-device' ? activeModal.device : null;
  const botToDelete = activeModal?.kind === 'delete-bot' ? activeModal.bot : null;

  return (
    <div>
      <CaRefreshBar active={refreshing} />

      {cfgBot ? renderBotConfigSubView() : renderDevicesOverview()}

      {syncDevice && (
        <CaConfirmDialog
          open
          title={syncDevice.readingSyncEnabled ? t('关闭个人已读与分组同步？', 'Disable personal read and group sync?') : t('开启个人已读与分组同步？', 'Enable personal read and group sync?')}
          description={syncDevice.readingSyncEnabled
            ? t(`「${syncDevice.name}」将停止共享已读进度、Bot 分组及名称和旧版置顶顺序。如果这是最后一台设备，中心将清空本组的同步记录。`,
              `“${syncDevice.name}” will stop sharing read progress, Bot groups and names, and legacy pin order. If it is the last device, the center will clear this group’s sync data.`)
            : t(`仅为你本人使用的设备开启。「${syncDevice.name}」（${syncDevice.deviceId}）将与本中心已开启同步的其他设备共享已读进度、Bot 分组及名称和旧版置顶顺序。此功能不传输消息正文、草稿或附件。`,
              `Only enable this for your own devices. “${syncDevice.name}” (${syncDevice.deviceId}) will share read progress, Bot groups and names, and legacy pin order with other devices in this center’s sync group. This feature does not send message content, drafts, or attachments.`)}
          confirmLabel={syncDevice.readingSyncEnabled ? t('关闭同步', 'Disable sync') : t('开启同步', 'Enable sync')}
          busy={readingSyncBusy}
          onCancel={() => setActiveModal(null)}
          onConfirm={handleReadingSync}
        />
      )}

      {/* Single modal slot: Remove Device Confirmation */}
      {deviceToRemove && (
        <RemoveDeviceDialog
          name={deviceToRemove.name}
          onClose={() => setActiveModal(null)}
          onRemove={async () => {
            await api.deleteDevice(deviceToRemove.deviceId);
            setError('');
            setNotice(t(`已移除设备 ${deviceToRemove.name}`, `Removed device ${deviceToRemove.name}`));
            void runLoad();
          }}
        />
      )}

      {/* Single modal slot: Pair / Re-pair Device QR (closing never revokes pending code) */}
      <CaModal
        open={activeModal?.kind === 'pairing'}
        onOpenChange={open => {
          if (!open) setActiveModal(null);
        }}
        title={
          pendingPairing?.target
            ? t(`重新绑定设备 · ${pendingPairing.target.name}`, `Re-pair Device · ${pendingPairing.target.name}`)
            : t('配对设备', 'Pair Device')
        }
        description={t('使用手机端或桌面端扫一扫 / 粘贴配对码即可完成绑定', 'Scan the QR code or paste the pairing code on mobile or desktop to pair')}
        variant="modal"
      >
        {pendingPairing ? (
          <div className="ca-form-stack ca-center-stack">
            <CaQrBox value={pendingPairing.code} label={t('设备配对二维码', 'Device pairing QR code')} renderQr={renderQr} />

            <div className="ca-muted ca-num">
              {t('有效期剩余 ', 'Expires in ')}
              <strong>{formatCountdown(pendingPairing.expiresAt, nowMs)}</strong>
              {pendingPairing.includesCa ? t(' · 已内嵌私有 CA 证书', ' · Private CA embedded') : ''}
            </div>

            <div className="ca-inline-row ca-wrap ca-justify-center">
              <CopyButton value={pendingPairing.code} label={t('复制配对码', 'Copy Code')} />
              <button
                type="button"
                className="ca-btn ca-btn-danger ca-btn-sm"
                onClick={() => void handleRevokePendingPairing()}
              >
                {t('作废此配对码', 'Revoke Code')}
              </button>
            </div>
            <p className="ca-field-help">
              {t('仅在可信设备上使用。关闭窗口不会作废配对码，可在设备页重新打开或作废。', 'Use only on a trusted device. Closing this window does not revoke the code. Reopen or revoke it on Devices.')}
            </p>
          </div>
        ) : (
          <div className="ca-empty">{t('正在生成配对码…', 'Generating pairing code…')}</div>
        )}
      </CaModal>

      {/* Single modal slot: Private CA Certificate Drawer */}
      <CaModal
        open={activeModal?.kind === 'ca'}
        onOpenChange={open => {
          if (!open && !caBusy) {
            setCaFormError('');
            setCaFormNotice('');
            setActiveModal(null);
          }
        }}
        title={t('私有 CA 证书', 'Private CA')}
        description={t('若中心使用自签或内网 HTTPS 证书，可在此配置信任根证书（新配对码将自动携带）', 'Configure a trusted root CA if the center uses a self-signed or private HTTPS certificate (embedded in new pairing codes)')}
        variant="drawer"
      >
        <div className="ca-form-stack">
          {caFormError && <CaNotice tone="danger">{caFormError}</CaNotice>}
          {caFormNotice && <CaNotice tone="ok">{caFormNotice}</CaNotice>}

          {caState && caState.certificates.length > 0 && (
            <div className="ca-cred-box">
              <div className="ca-field-label ca-mb-1">
                {t(`当前已解析证书 (${caState.certificates.length})`, `Parsed Certificates (${caState.certificates.length})`)}
              </div>
              {caState.certificates.map(cert => (
                <div key={cert.fingerprint256} className="ca-muted ca-mt-1">
                  <div>{cert.subject}</div>
                  <div className="ca-mono">
                    {t(`有效期至 ${formatTime(cert.validTo, locale)}`, `Valid until ${formatTime(cert.validTo, locale)}`)}
                  </div>
                </div>
              ))}
            </div>
          )}

          <div className="ca-field">
            <label className="ca-field-label" htmlFor={`${idPrefix}-private-ca-pem`}>
              {t('PEM 根证书内容', 'PEM Root Certificate')}
            </label>
            <textarea
              id={`${idPrefix}-private-ca-pem`}
              rows={8}
              className="ca-textarea ca-mono"
              disabled={caBusy}
              placeholder={'-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----'}
              value={caDraft}
              onChange={e => setCaDraft(e.target.value)}
            />
          </div>

          <div className="ca-form-actions ca-form-actions-between">
            <button
              type="button"
              className="ca-btn ca-btn-danger ca-btn-sm"
              disabled={caBusy || !caState?.ca}
              onClick={() => void handleSaveCa(null)}
            >
              {t('清除证书', 'Clear Certificate')}
            </button>
            <div className="ca-inline-row">
              <button
                type="button"
                className="ca-btn ca-btn-sm"
                disabled={caBusy}
                onClick={() => {
                  setCaFormError('');
                  setCaFormNotice('');
                  setActiveModal(null);
                }}
              >
                {t('关闭', 'Close')}
              </button>
              <button
                type="button"
                className="ca-btn ca-btn-primary ca-btn-sm"
                disabled={caBusy || !caDraft.trim()}
                onClick={() => void handleSaveCa(caDraft)}
              >
                <LabelStack
                  active={caBusy ? t('保存中…', 'Saving…') : t('保存证书', 'Save Certificate')}
                  labels={[t('保存证书', 'Save Certificate'), t('保存中…', 'Saving…')]}
                />
              </button>
            </div>
          </div>
        </div>
      </CaModal>

      {/* Single modal slot: Create Bot */}
      <CaModal
        open={Boolean(createModal)}
        onOpenChange={open => {
          if (!open && !createBotBusy) setActiveModal(null);
        }}
        title={t(`在「${createModal?.device.name ?? ''}」新建 Bot`, `New Bot on "${createModal?.device.name ?? ''}"`)}
        variant="modal"
      >
        <form key={createModal?.device.deviceId} className="ca-form-stack" onSubmit={e => void handleCreateBot(e)}>
          {!createBotBusy && createModal?.error && <CaNotice tone="danger">{createModal.error}</CaNotice>}

          <div className="ca-field">
            <label className="ca-field-label" htmlFor={`${idPrefix}-new-bot-role`}>
              {t('Bot 名称', 'Bot Name')} <span className="ca-req">*</span>
            </label>
            <input
              id={`${idPrefix}-new-bot-role`}
              type="text"
              className="ca-input"
              required
              disabled={createBotBusy}
              placeholder={t('例如：代码助手 / 运维助理', 'e.g. Coding Assistant / Ops Helper')}
              name="role"
            />
          </div>

          <div className="ca-field">
            <label className="ca-field-label" htmlFor={`${idPrefix}-new-bot-model`}>{t('模型选择', 'Model')}</label>
            <select
              id={`${idPrefix}-new-bot-model`}
              className="ca-select"
              disabled={createBotBusy}
              name="modelRef"
            >
              <option value="">{t(`跟随默认（${globalDefaultName}）`, `Follow default (${globalDefaultName})`)}</option>
              {sortedPickerModels.map(m => (
                <option key={m.modelRef} value={m.modelRef}>
                  {m.name} ({m.modelRef})
                </option>
              ))}
            </select>
          </div>

          <div className="ca-field">
            <label className="ca-field-label" htmlFor={`${idPrefix}-new-bot-desc`}>{t('简介（可选）', 'Description (optional)')}</label>
            <input
              id={`${idPrefix}-new-bot-desc`}
              type="text"
              className="ca-input"
              disabled={createBotBusy}
              placeholder={t('简述职责或定位', 'Briefly describe its role')}
              name="description"
            />
          </div>

          <div className="ca-field">
            <label className="ca-field-label" htmlFor={`${idPrefix}-new-bot-cwd`}>{t('工作目录 CWD（可选）', 'Working Directory CWD (optional)')}</label>
            <input
              id={`${idPrefix}-new-bot-cwd`}
              type="text"
              className="ca-input ca-mono"
              disabled={createBotBusy}
              placeholder={t('留空由设备端分配默认目录', 'Leave empty to use device default')}
              name="cwd"
            />
          </div>

          <label className="ca-check-label">
            <input
              type="checkbox"
              disabled={createBotBusy}
              name="makePrimary"
            />
            <span>{t('设为此设备主 Bot', 'Set as Primary Bot on this device')}</span>
          </label>

          <div className="ca-form-actions">
            <button
              type="button"
              className="ca-btn"
              disabled={createBotBusy}
              onClick={() => setActiveModal(null)}
            >
              {t('取消', 'Cancel')}
            </button>
            <button type="submit" className="ca-btn ca-btn-primary" disabled={createBotBusy}>
              <LabelStack
                active={createBotBusy ? t('创建中…', 'Creating…') : t('创建 Bot', 'Create Bot')}
                labels={[t('创建 Bot', 'Create Bot'), t('创建中…', 'Creating…')]}
              />
            </button>
          </div>
        </form>
      </CaModal>

      <CaConfirmDialog
        open={activeModal?.kind === 'abandon-create'}
        title={t('放弃原创建请求？', 'Discard the original create request?')}
        description={t('只清除此处的记录，不会取消设备上的创建。再次新建可能产生重复的 Bot。', 'This only clears the local record. It does not cancel creation on the device. Creating again may result in a duplicate Bot.')}
        confirmLabel={t('确认放弃', 'Discard')}
        danger
        onCancel={() => setActiveModal(null)}
        onConfirm={() => {
          if (activeModal?.kind === 'abandon-create') creations.replace(activeModal.record, null);
          setActiveModal(null);
        }}
      />

      {/* Single modal slot: Confirm Delete Bot */}
      <CaConfirmDialog
        open={Boolean(botToDelete)}
        title={t('删除 Bot', 'Delete Bot')}
        description={
          botToDelete ? (
            <>
              <span>
                {t(`彻底删除 Bot「${botToDelete.name}」后将无法恢复，该 Bot 的配置与中心绑定将被永久清除。`, `Permanently deleting Bot "${botToDelete.name}" cannot be undone. Its settings and center bindings will be removed.`)}
              </span>
              {deleteBotError ? (
                <>
                  <br />
                  <span className="ca-error-text">{deleteBotError}</span>
                </>
              ) : null}
            </>
          ) : ''
        }
        confirmLabel={deletingBot ? t('删除中…', 'Deleting…') : t('删除 Bot', 'Delete Bot')}
        cancelLabel={t('取消', 'Cancel')}
        danger
        busy={deletingBot}
        onCancel={() => {
          if (!deletingBot) {
            setDeleteBotError('');
            setActiveModal(null);
          }
        }}
        onConfirm={() => void handleConfirmDeleteBot()}
      />
    </div>
  );
}
