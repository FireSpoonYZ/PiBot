// Bot 模型配置（模型 / 思考强度 / 工具调用方式）的数据层：读取、乐观即时保存、CAS 串行提交。
import { useCallback, useLayoutEffect, useMemo, useState } from 'react';
import { applyBotModelOverridePatch } from '../../../center-contract/model-selection.js';
import { sameBrokerSession, sameBrokerTarget } from '../connection/identity.ts';
import type { CenterBotModelConfig, CenterModelSelection, CenterModelPicker } from '../../../host-core/desktop-client.js';
import type { DesktopIdentity, DesktopPanelApi } from '../connection/types.ts';
import { errorText, useText } from '../ui';
import { errorCodeOf, isCenterAuthOrBindError } from './centerAdminBroker';
import { publishBotModelConfigChange, subscribeBotModelConfigChange } from './modelConfigSync';

export type ToolMode = 'inherit' | 'standard' | 'codemode' | 'codemode_only';

export function toolModeFromSelection(selection?: CenterModelSelection | null): ToolMode {
  if (!selection) return 'inherit';
  if (selection.codemodeOnly === true) return 'codemode_only';
  if (selection.codemode === true) return 'codemode';
  if (selection.codemode === false) return 'standard';
  return 'inherit';
}

/** 只有本次写入已确认且目标仍在当前界面时，才返回配置。 */
type SaveResult = Promise<CenterBotModelConfig | undefined>;

export interface BotModelConfigState {
  loading: boolean;
  busy: boolean;
  saving: boolean;
  oauthRevoked: boolean;
  notConnected: boolean;
  config?: CenterBotModelConfig;
  catalog?: CenterModelPicker;
  /** 已确认 overrides 叠加尚未完成的选择。 */
  draft: CenterModelSelection;
  error: string;
  notice: string;
  setError(message: string): void;
  dismissError(): void;
  setStarredModels(starredModels: string[]): void;
  selectModelRef(value: string | undefined): SaveResult;
  selectThinkingLevel(value: string | undefined): SaveResult;
  selectToolMode(mode: ToolMode): SaveResult;
  reload(): Promise<void>;
}

interface ModelView {
  config?: CenterBotModelConfig;
  catalog?: CenterModelPicker;
  reading: boolean;
  pending: CenterModelSelection[];
  oauthRevoked: boolean;
  notConnected: boolean;
  error: string;
  notice: string;
}

const connected = { oauthRevoked: false, notConnected: false };
const initialView: ModelView = { ...connected, reading: true, pending: [], error: '', notice: '' };

function failureState(failure: unknown) {
  const auth = isCenterAuthOrBindError(failure);
  if (auth.oauthRevoked || auth.unauthorized) return { oauthRevoked: true, notConnected: false, error: '' };
  if (auth.notConnected) return { oauthRevoked: false, notConnected: true, error: '' };
  return { error: errorText(failure) };
}

export function useBotModelConfig(api: DesktopPanelApi, identity: DesktopIdentity, deviceId: string, botId: string): BotModelConfigState {
  const t = useText();
  const { profileId, targetDeviceId, kind, generation } = identity;
  // relay 可为其他设备冻结操作身份，校验连接时仍以当前 broker 的实际目标为准。
  const owner = api.identity;
  const online = api.transportConnected && sameBrokerSession(owner, identity);
  // 队列持有原目标的身份和 CAS 基线；切换后已入队的选择仍按序执行，但不再通知界面或总线。
  const target = useMemo(() => ({
    identity: { profileId, targetDeviceId, kind, generation },
    source: Symbol('useBotModelConfig'),
    active: false,
    owner: owner && { ...owner },
    isCurrent() {
      return this.active && api.transportConnected && sameBrokerTarget(this.owner, api.identity);
    },
    canSend() {
      return api.transportConnected && sameBrokerSession(this.identity, api.identity);
    },
    readId: 0,
    starsDuringRead: undefined as string[] | undefined,
    queue: Promise.resolve<CenterBotModelConfig | undefined>(undefined),
    noticeTimer: undefined as ReturnType<typeof setTimeout> | undefined,
    view: initialView,
  }), [api, online, owner?.targetDeviceId, profileId, targetDeviceId, kind, generation, deviceId, botId]);

  const [snapshot, setSnapshot] = useState({ source: target.source, view: initialView });
  const view = snapshot.source === target.source ? snapshot.view : initialView;
  const update = useCallback((patch: Partial<ModelView>) => {
    target.view = { ...target.view, ...patch };
    if (target.isCurrent()) setSnapshot({ source: target.source, view: target.view });
  }, [target]);

  const load = useCallback(async (knownConfig?: CenterBotModelConfig) => {
    if (!target.isCurrent()) return;
    // 写入期间的刷新等队列排空；新读、选择、同步事件和 StrictMode 清理均可使旧读失效。
    const id = ++target.readId;
    if (target.view.pending.length) await target.queue;
    if (id !== target.readId || !target.isCurrent()) return;
    target.starsDuringRead = undefined;
    // 后台读回只更新基线，不能抹掉本次写入失败的提示。
    update({ reading: true });
    try {
      const [models, config] = await Promise.all([
        api.broker(target.identity, 'center_model_picker_get', {}),
        knownConfig ?? api.broker(target.identity, 'center_bot_model_get', { deviceId, botId }),
      ]);
      if (id !== target.readId || !target.isCurrent()) return;
      const catalog = target.starsDuringRead ? { ...models, starredModels: target.starsDuringRead } : models;
      update({ ...connected, config, catalog, reading: false });
    } catch (failure) {
      if (id === target.readId) update({ ...failureState(failure), reading: false });
    }
  }, [api, target, deviceId, botId, update]);

  const applyStars = useCallback((starredModels: string[]) => {
    target.starsDuringRead = starredModels;
    const { catalog } = target.view;
    if (catalog) update({ catalog: { ...catalog, starredModels } });
  }, [target, update]);

  useLayoutEffect(() => {
    if (!online) return;
    target.active = true;
    const unsubscribe = subscribeBotModelConfigChange(event => {
      if (!target.isCurrent() || event.source === target.source) return;
      if (event.kind === 'stars') {
        applyStars(event.starredModels);
        return;
      }
      if (event.kind === 'all') {
        void load();
        return;
      }
      if (event.deviceId !== deviceId || event.botId !== botId) return;
      if (!event.config || target.view.pending.length) {
        void load();
        return;
      }
      ++target.readId;
      update({ ...connected, config: event.config, reading: false });
      const { catalog } = target.view;
      const ref = event.config.effective.modelRef;
      if (!catalog || (ref && !catalog.models.some(model => model.modelRef === ref))) void load(event.config);
    });
    void load();
    return () => {
      target.active = false;
      ++target.readId;
      unsubscribe();
      clearTimeout(target.noticeTimer);
    };
  }, [online, target, deviceId, botId, load, applyStars, update]);

  const commit = (patch: CenterModelSelection): SaveResult => {
    if (!target.isCurrent() || !target.view.config) return Promise.resolve(undefined);
    ++target.readId;
    update({ reading: false, pending: [...target.view.pending, patch], error: '', notice: '' });
    const task = target.queue.then(async () => {
      try {
        const base = target.view.config;
        if (!base || !target.canSend()) {
          update({ pending: target.view.pending.slice(1), notConnected: true });
          return;
        }
        const config = await api.broker(target.identity, 'center_bot_model_set', {
          deviceId, botId, expectedRevision: base.revision, value: applyBotModelOverridePatch(base.overrides, patch),
        });
        update({ ...connected, config, pending: target.view.pending.slice(1), notice: t('已保存', 'Saved') });
        if (!target.isCurrent()) return;
        clearTimeout(target.noticeTimer);
        target.noticeTimer = setTimeout(() => update({ notice: '' }), 2400);
        publishBotModelConfigChange({ kind: 'bot', deviceId, botId, config, source: target.source });
        return config;
      } catch (failure) {
        const code = errorCodeOf(failure);
        const conflict = code === 'REVISION_CONFLICT' || code === 'REQUEST_CONFLICT';
        const problem = conflict
          ? { error: t('模型配置已更改，本次选择未保存，请核对后重试。', 'Model settings changed. Your selection was not saved. Review and retry.') }
          : failureState(failure);
        update({ ...problem, pending: target.view.pending.slice(1), notice: '' });
        if (conflict) void load();
      }
    });
    target.queue = task;
    return task;
  };

  const { config, catalog, reading, pending, oauthRevoked, notConnected, error, notice } = view;
  const saving = pending.length > 0;
  const draft = pending.reduce(applyBotModelOverridePatch, config?.overrides ?? {});

  return {
    loading: online && reading && !config && !oauthRevoked && !notConnected,
    busy: online && (reading || saving),
    saving,
    oauthRevoked,
    notConnected: !online || notConnected,
    config,
    catalog,
    draft,
    error,
    notice,
    setError: message => update({ error: message }),
    dismissError: () => update({ error: '' }),
    setStarredModels: starredModels => {
      if (!target.isCurrent()) return;
      applyStars(starredModels);
      publishBotModelConfigChange({ kind: 'stars', starredModels, source: target.source });
    },
    selectModelRef: value => commit({ modelRef: value ?? null }),
    selectThinkingLevel: value => commit({ thinkingLevel: value ?? null }),
    selectToolMode: mode => commit(mode === 'inherit'
      ? { codemode: null, codemodeOnly: null }
      : { codemode: mode !== 'standard', codemodeOnly: mode === 'codemode_only' }),
    reload: () => {
      update({ error: '' });
      return load();
    },
  };
}
