// Bot 能力（插件/MCP/技能）数据逻辑：桌面 BotCapabilities 与手机 CapabilitiesPage 共用。
// 只经中心管理接口（owner 会话 + CAS 写入）读写，不经过目标 Host、不启用旧本地 getBotExtensions；
// 目标离线仍可在中心保存，但只有中心回执 applied 才显示“已生效”，不伪报。
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  CenterBotCapabilityEntry,
  CenterDeviceRuntimeStatus,
  JsonObject,
  JsonSchema,
  JsonValue,
} from '../../../host-core/desktop-client.js';
import { createBrokerCenterTransport, createCenterApi } from '../center-admin/transport.ts';
import type { DesktopIdentity, DesktopPanelApi } from '../connection/types.ts';
import { isSharedGoogleCapabilityEntry } from '../google/googleCopy.ts';
import { isMemoryPluginPackageId } from '../memory/types.ts';
import { activateForBot } from './centerAdminBroker';
import { toError } from '../connection/remoteError.ts';

export type FieldKind = 'string' | 'number' | 'boolean' | 'enum';

export interface Field {
  key: string;
  kind: FieldKind;
  title?: string;
  description?: string;
  hasDefault: boolean;
  defaultValue?: JsonValue;
  options?: string[];
  optionNames?: string[];
}

export interface Editor {
  installationId: string;
  /** 打开编辑器时的 CAS 基线；自动拉取不会替换它。 */
  revision: number;
  enabled: boolean;
  overrides: JsonObject;
}

const REFRESH_MS = 2500;
export const formatRemoteError = (err: { code: string; message: string }): string =>
  err.message.startsWith(`${err.code}:`) ? err.message : `${err.code}: ${err.message}`;

export const isObject = (value: unknown): value is JsonObject =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** 扁平标量属性可逐项“继承/覆盖”；嵌套、数组、未知类型返回 null（不提供逐项编辑）。
    uiSchema 顶层字段标记 ui:widget=hidden 的旧键不展示。 */
export function flatFields(schema: JsonSchema | undefined, uiSchema?: JsonObject): Field[] | null {
  if (!isObject(schema)) return null;
  const properties = schema.properties;
  if (properties === undefined) return Object.keys(schema).length === 0 ? [] : null;
  if (!isObject(properties)) return null;
  const fields: Field[] = [];
  for (const [key, raw] of Object.entries(properties)) {
    if (!isObject(raw)) return null;
    const fieldUi = uiSchema?.[key];
    if (isObject(fieldUi) && fieldUi['ui:widget'] === 'hidden') continue;
    const values = raw.enum;
    const names = raw.enumNames;
    const base: Field = {
      key,
      kind: 'string',
      ...(typeof raw.title === 'string' && raw.title ? { title: raw.title } : {}),
      ...(typeof raw.description === 'string' && raw.description ? { description: raw.description } : {}),
      hasDefault: 'default' in raw,
      ...('default' in raw ? { defaultValue: raw.default } : {}),
    };
    if (raw.type === 'string' && Array.isArray(values) && values.every((value) => typeof value === 'string')) {
      fields.push({
        ...base,
        kind: 'enum',
        options: values as string[],
        ...(Array.isArray(names) && names.length === values.length && names.every((name) => typeof name === 'string')
          ? { optionNames: names as string[] }
          : {}),
      });
    } else if (raw.type === 'boolean') {
      fields.push({ ...base, kind: 'boolean' });
    } else if (raw.type === 'string') {
      fields.push(base);
    } else if (raw.type === 'number' || raw.type === 'integer') {
      fields.push({ ...base, kind: 'number' });
    } else {
      return null;
    }
  }
  return fields;
}

/** 勾选覆写时的初值：优先全局值，其次 schema default；保留显式 false/0，都不存在才写 null。 */
export function initialOverride(field: Field, globalValue: JsonValue | undefined): JsonValue {
  return globalValue ?? (field.hasDefault ? (field.defaultValue as JsonValue) : null);
}

/** 只有全局启用且已生效才可为本 Bot 开启；disabled/unknown/读取失败一律不算 ready。 */
export function globallyReady(entry: CenterBotCapabilityEntry): boolean {
  return entry.installation.enabled === true && entry.installation.activation?.status === 'enabled';
}

export interface UseBotCapabilitiesOptions {
  api: DesktopPanelApi;
  identity: DesktopIdentity;
  deviceId: string;
  botId: string;
  t: (zh: string, en: string) => string;
  /** 仅手机的显式启用操作允许先激活全局安装。 */
  activateOnToggle?: boolean;
  waitForFreshRuntime?: boolean;
  mode?: 'tools' | 'all';
}

interface Requests {
  load: (probeSession?: boolean) => Promise<void>;
  reading: boolean;
  busy: boolean;
  needLogin: boolean;
}

export function useBotCapabilities({
  api, identity: { profileId, targetDeviceId, generation, kind }, deviceId, botId, t,
  activateOnToggle = false, waitForFreshRuntime, mode = 'tools',
}: UseBotCapabilitiesOptions) {
  const identity = useMemo(
    () => ({ profileId, targetDeviceId, generation, kind }),
    [profileId, targetDeviceId, generation, kind],
  );
  const [entries, setEntries] = useState<CenterBotCapabilityEntry[]>([]);
  const [memoryPolicySupported, setMemoryPolicySupported] = useState(false);
  const memoryApi = useMemo(() => createCenterApi(createBrokerCenterTransport((op, params) =>
    api.broker(identity, op as 'center_admin_request', params as { method: string; path: string; body?: unknown }),
  )), [api, identity]);
  // 仅在确认支持统一记忆策略后隐藏底层开关，兼容旧中心。
  const visibleEntries = useMemo(() => entries.filter(entry =>
    (mode === 'all' || entry.installation.kind !== 'skill') &&
    !isSharedGoogleCapabilityEntry(entry) &&
    (!memoryPolicySupported || !isMemoryPluginPackageId(entry.installation.packageId)),
  ), [entries, mode, memoryPolicySupported]);
  const [runtime, setRuntime] = useState<CenterDeviceRuntimeStatus | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [needLogin, setNeedLogin] = useState(false);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [readError, setReadError] = useState('');
  const [notice, setNotice] = useState('');
  const requests = useRef<Requests | null>(null);
  // t 每次渲染都是新闭包：放进 ref，避免把 load 的 useCallback 依赖打穿成每帧重跑。
  const textRef = useRef(t);
  textRef.current = t;

  const load = useCallback(async (probeSession = true): Promise<void> => {
    const current = requests.current;
    if (!current || current.reading || current.busy || current.needLogin || document.hidden) return;
    current.reading = true;
    try {
      const [list, status] = await Promise.all([
        api.broker(identity, 'center_bot_capabilities_get', { deviceId, botId }),
        api.broker(identity, 'center_runtime_status', { deviceId }).catch(() => null),
      ]);
      if (current !== requests.current) return;
      if (!Array.isArray(list)) throw new Error('invalid capability list');
      // 只替换基线与运行态；未保存的编辑器草稿不受影响。
      setEntries(list);
      setRuntime(status);
      setLoaded(true);
      setReadError('');
    } catch (failure) {
      if (current !== requests.current) return;
      const err = toError(failure);
      if (err.code === 'CONTROL_UNAUTHORIZED') {
        current.needLogin = true;
        setNeedLogin(true);
        setReadError(probeSession ? '' : textRef.current('需要先在中心以管理员身份登录。', 'Center administrator login required.'));
        return;
      }
      setReadError(formatRemoteError(err));
    } finally {
      current.reading = false;
    }
  }, [api, identity, deviceId, botId]);

  useLayoutEffect(() => {
    requests.current = { load, reading: false, busy: false, needLogin: false };
    setEntries([]);
    setRuntime(null);
    setLoaded(false);
    setNeedLogin(false);
    setMemoryPolicySupported(false);
    setEditor(null);
    setBusy('');
    setReadError('');
    setError('');
    setNotice('');
    void load();
    const tick = () => void load(false);
    const timer = setInterval(tick, REFRESH_MS);
    document.addEventListener('visibilitychange', tick);
    return () => {
      requests.current = null;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [load, setError]);

  function beginWrite(id: string): Requests | null {
    const current = requests.current;
    if (!current || current.load !== load || current.busy) return null;
    // 同步上锁并替换请求标识，写前发出的慢读不能回滚新配置。
    const write = { ...current, reading: false, busy: true };
    requests.current = write;
    setBusy(id);
    setError('');
    setNotice('');
    return write;
  }

  function finishWrite(write: Requests): void {
    if (write !== requests.current) return;
    write.busy = false;
    setBusy('');
  }

  async function save(
    entry: CenterBotCapabilityEntry,
    enabled: boolean,
    submitted?: Editor,
  ): Promise<void> {
    const { installationId } = entry.installation;
    if (entry.config.deviceId !== deviceId || entry.config.botId !== botId ||
        entry.config.installationId !== installationId) return;
    if (requests.current?.load !== load || requests.current.busy || requests.current.needLogin) return;
    const needsActivation = enabled && !globallyReady(entry);
    if (needsActivation && (submitted || !activateOnToggle) && !entry.config.enabled) {
      setError(textRef.current('该能力全局未启用（或启用未完成），不能为本 Bot 开启；请先在中心启用并等待生效。', 'The capability is not enabled globally yet; enable it in the center first.'));
      return;
    }
    const write = beginWrite(installationId);
    if (!write) return;
    try {
      if (needsActivation && !submitted && activateOnToggle) {
        await activateForBot(api, identity, entry, t);
        if (write !== requests.current) return;
      }
      const config = await api.broker(identity, 'center_bot_capability_set', {
        deviceId,
        botId,
        installationId,
        expectedRevision: submitted?.revision ?? entry.config.revision,
        enabled,
        overrides: submitted?.overrides ?? entry.config.overrides,
      });
      if (write !== requests.current) return;
      if (config.installationId !== installationId || config.botId !== botId || config.deviceId !== deviceId) {
        setError(t('保存回执与所选能力不符，无法确认保存结果。', 'The response was for another capability. Save could not be confirmed.'));
        return;
      }
      setEntries((previous) =>
        previous.map((item) => (item.installation.installationId === installationId ? { ...item, config } : item)),
      );
      // 保存响应只有中心配置。旧运行回执不能证明新配置已应用。
      if (waitForFreshRuntime) setRuntime(null);
      if (submitted) setEditor(current => current === submitted ? null : current);
      setNotice(runtime && !runtime.online
        ? textRef.current('已保存到中心；目标设备离线，待其上线后再同步应用。', 'Saved to the center; the target is offline and will sync when it reconnects.')
        : textRef.current('已保存到中心；目标应用完成后状态才会变为已生效。', 'Saved to the center; effective only after the target applies it.'));
    } catch (failure) {
      if (write !== requests.current) return;
      const err = toError(failure);
      if (err.code === 'CONTROL_UNAUTHORIZED') {
        write.needLogin = true;
        setNeedLogin(true);
      }
      if (err.code !== 'REQUEST_CONFLICT' && err.code !== 'REVISION_CONFLICT') {
        setError(formatRemoteError(err));
        return;
      }
      showConflict();
    } finally {
      finishWrite(write);
    }
    void load(false);
  }

  function showConflict(): void {
    setError(textRef.current('配置已在别处更新。本次未保存，草稿已保留。', 'Settings changed elsewhere. Nothing was saved. Your draft was kept.'));
    setNotice('');
  }

  function openEditor(entry: CenterBotCapabilityEntry): void {
    setEditor({
      installationId: entry.installation.installationId,
      revision: entry.config.revision,
      enabled: entry.config.enabled,
      overrides: entry.config.overrides,
    });
    setError('');
    setNotice('');
  }

  function setOverride(key: string, value: JsonValue | undefined): void {
    setEditor((current) => {
      if (!current) return current;
      const overrides = { ...current.overrides };
      if (value === undefined) delete overrides[key];
      else overrides[key] = value;
      return { ...current, overrides };
    });
  }

  async function saveEditor(entry: CenterBotCapabilityEntry): Promise<void> {
    if (!editor || requests.current?.load !== load || requests.current.busy) return;
    if (editor.installationId !== entry.installation.installationId) return;
    const remote = entries.find(item => item.installation.installationId === editor.installationId);
    if (!remote || editor.revision !== entry.config.revision || editor.revision !== remote.config.revision) {
      showConflict();
      return;
    }
    await save(remote, editor.enabled, editor);
  }

  const receipt = runtime?.bots?.find((item) => item.botId === botId);
  const capabilityErrors = runtime?.capabilityErrors?.filter((item) => item.botId === botId) ?? [];

  return {
    entries,
    visibleEntries,
    memoryApi,
    setMemoryPolicySupported,
    runtime,
    loaded,
    needLogin,
    editor,
    setEditor,
    busy,
    error: error || readError,
    setError,
    notice,
    setNotice,
    toggle: (entry: CenterBotCapabilityEntry, enabled: boolean) => save(entry, enabled),
    openEditor,
    setOverride,
    saveEditor,
    receipt,
    capabilityErrors,
  };
}
