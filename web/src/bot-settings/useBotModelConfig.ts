// Bot 模型配置（模型 / 思考强度 / 工具调用方式）的数据层：读取、乐观即时保存、CAS 串行提交。
import { useCallback, useLayoutEffect, useMemo, useState } from 'react';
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
  selectModelRef(value: string | undefined): Promise<void>;
  selectThinkingLevel(value: string | undefined): Promise<void>;
  selectToolMode(mode: ToolMode): Promise<void>;
  reload(): Promise<void>;
}

type Mutation = (selection: CenterModelSelection) => void;

function selectOverride(key: 'modelRef' | 'thinkingLevel', value: string | undefined): Mutation {
  return next => {
    if (value === undefined) delete next[key];
    else next[key] = value;
  };
}

interface ModelView {
  config?: CenterBotModelConfig;
  catalog?: CenterModelPicker;
  reading: boolean;
  pending: Mutation[];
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
  // 队列持有原目标的身份和 CAS 基线；切换后已入队的选择仍按序执行，但不再通知界面或总线。
  const target = useMemo(() => ({
    identity: { profileId, targetDeviceId, kind, generation },
    source: Symbol('useBotModelConfig'),
    active: false,
    readId: 0,
    starsDuringRead: undefined as string[] | undefined,
    queue: Promise.resolve(),
    noticeTimer: undefined as ReturnType<typeof setTimeout> | undefined,
    view: initialView,
  }), [api, profileId, targetDeviceId, kind, generation, deviceId, botId]);

  const [snapshot, setSnapshot] = useState({ source: target.source, view: initialView });
  const view = snapshot.source === target.source ? snapshot.view : initialView;
  const update = useCallback((patch: Partial<ModelView>) => {
    target.view = { ...target.view, ...patch };
    if (target.active) setSnapshot({ source: target.source, view: target.view });
  }, [target]);

  const load = useCallback(async (knownConfig?: CenterBotModelConfig) => {
    if (!target.active) return;
    // 写入期间的刷新等队列排空；新读、选择、同步事件和 StrictMode 清理均可使旧读失效。
    const id = ++target.readId;
    if (target.view.pending.length) await target.queue;
    if (id !== target.readId) return;
    target.starsDuringRead = undefined;
    update({ reading: true, error: '' });
    try {
      const [models, config] = await Promise.all([
        api.broker(target.identity, 'center_model_picker_get', {}),
        knownConfig ?? api.broker(target.identity, 'center_bot_model_get', { deviceId, botId }),
      ]);
      if (id !== target.readId) return;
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
    target.active = true;
    const unsubscribe = subscribeBotModelConfigChange(event => {
      if (!target.active || event.source === target.source) return;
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
  }, [target, deviceId, botId, load, applyStars, update]);

  const commitMutation = (mutate: Mutation) => {
    if (!target.active) return Promise.resolve();
    ++target.readId;
    update({ reading: false, pending: [...target.view.pending, mutate], error: '', notice: '' });
    const task = target.queue.then(async () => {
      try {
        const base = target.view.config ?? await api.broker(target.identity, 'center_bot_model_get', { deviceId, botId });
        const value = { ...base.overrides };
        mutate(value);
        const config = await api.broker(target.identity, 'center_bot_model_set', {
          deviceId, botId, expectedRevision: base.revision, value,
        });
        update({ ...connected, config, pending: target.view.pending.slice(1), notice: t('已保存', 'Saved') });
        if (!target.active) return;
        clearTimeout(target.noticeTimer);
        target.noticeTimer = setTimeout(() => update({ notice: '' }), 2400);
        publishBotModelConfigChange({ kind: 'bot', deviceId, botId, config, source: target.source });
      } catch (failure) {
        const pending = target.view.pending.slice(1);
        update({ ...failureState(failure), pending, notice: '' });
        const code = errorCodeOf(failure);
        if (!pending.length && (code === 'REVISION_CONFLICT' || code === 'REQUEST_CONFLICT')) void load();
      }
    });
    target.queue = task;
    return task;
  };

  const { config, catalog, reading, pending, oauthRevoked, notConnected, error, notice } = view;
  const saving = pending.length > 0;
  const draft = { ...config?.overrides };
  for (const mutate of pending) mutate(draft);

  return {
    loading: reading && !config && !oauthRevoked && !notConnected,
    busy: reading || saving,
    saving,
    oauthRevoked,
    notConnected,
    config,
    catalog,
    draft,
    error,
    notice,
    setError: message => update({ error: message }),
    dismissError: () => update({ error: '' }),
    setStarredModels: starredModels => {
      if (!target.active) return;
      applyStars(starredModels);
      publishBotModelConfigChange({ kind: 'stars', starredModels, source: target.source });
    },
    selectModelRef: value => commitMutation(selectOverride('modelRef', value)),
    selectThinkingLevel: value => commitMutation(selectOverride('thinkingLevel', value)),
    selectToolMode: mode => commitMutation(next => {
      if (mode === 'inherit') {
        delete next.codemode;
        delete next.codemodeOnly;
      } else {
        next.codemode = mode !== 'standard';
        next.codemodeOnly = mode === 'codemode_only';
      }
    }),
    reload: () => load(),
  };
}
