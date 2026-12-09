// Bot 设置工作台（桌面端）：统一 6 大核心设置项（模型 / 人设 / 技能 / 工具扩展 / 定时任务 / 密码凭据）。
// 模型采用免密二态即点即存视图，技能由 BotSkillsPage 独立承担，工具扩展仅展示 MCP 与插件。
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { RefreshCw } from 'lucide-react';
import {
  BOT_PRESET_CATEGORIES,
  BOT_PRESET_SKILLS,
  SOUL_SNIPPETS,
  type BotPresetCategory,
} from '../../../center-contract/bot-presets.js';
import type {
  CenterBotModelConfig,
  CenterBotPreset,
  CenterModelPicker,
  CenterModelSelection,
} from '../../../host-core/desktop-client.js';
import type { BotSoul, ModelCatalogEntry, RemoteControlMethodMap } from '../../../host-core/index.js';
import { toError } from './api';
import { BotCapabilities } from './BotCapabilities';
import { BotSchedules } from './BotSchedules';
import { openCenterManagement } from './CenterGate';
import type { CenterAdminTab } from './SettingsPanel';
import type { DesktopIdentity, DesktopPanelApi } from './types';
import { BotSkillsPage } from '../../../web/src/bot-settings/BotSkillsPage';
import { publishBotModelConfigChange, subscribeBotModelConfigChange } from '../../../web/src/bot-settings/modelConfigSync';
import { ModelPicker } from '../../../web/src/bot-settings/ModelPicker';
import { ActionBar, ConfirmDialog, useDirtyForm } from '../../../web/src/components/ui';
import { Markdown } from '../../../web/src/Markdown';
import { useText } from '../../../web/src/ui';
import { VaultPanel, type VaultCall } from '../../../web/src/vault/VaultPanel';
import './BotSettings.css';

/** 与 Host 的公开上限一致（UTF-8 字节）。 */
const SOUL_MAX_BYTES = 64 * 1024;

const THINKING_CHOICES: Array<{ value: string | undefined; label: string }> = [
  { value: undefined, label: '跟随默认' },
  { value: 'off', label: '关闭' },
  { value: 'minimal', label: '极简' },
  { value: 'low', label: '轻度' },
  { value: 'medium', label: '均衡' },
  { value: 'high', label: '深度' },
  { value: 'xhigh', label: '极致' },
  { value: 'max', label: '最大' },
];

type CodeModeChoice = 'inherit' | 'standard' | 'hybrid' | 'only';

const CODEMODE_CHOICES: Array<{ id: CodeModeChoice; label: string; desc: string }> = [
  { id: 'inherit', label: '跟随全局设置', desc: '使用中心全局默认的工具调用方式' },
  { id: 'standard', label: '标准工具调用', desc: '直接向模型暴露全部已启用工具定义' },
  { id: 'hybrid', label: '混合模式（支持 Code Mode）', desc: '保留标准工具并允许在受控沙箱编排调用' },
  { id: 'only', label: '仅 Code Mode（按需加载）', desc: '减少上下文占用，按需发现并执行工具' },
];

type SoulPresetCategoryFilter = 'all' | BotPresetCategory;

const SOUL_PRESET_SKILL_DISPLAY_NAME = new Map<string, string>(
  BOT_PRESET_SKILLS.map((skill) => [skill.packageId, skill.displayName]),
);

function soulPresetSkillLabel(skill: { packageId: string; skillName: string; displayName: string }): string {
  const display = skill.displayName.trim();
  if (display && display !== skill.skillName) return display;
  return SOUL_PRESET_SKILL_DISPLAY_NAME.get(skill.packageId) ?? display;
}

function soulPresetCategoryLabel(
  category: SoulPresetCategoryFilter,
  t: (zh: string, en: string) => string,
): string {
  switch (category) {
    case 'all': return t('全部', 'All');
    case 'coding': return t('编码研发', 'Coding');
    case 'releases': return t('版本发布', 'Releases');
    case 'support': return t('支持与反馈', 'Support');
    case 'planning': return t('规划与文档', 'Planning');
    case 'ops': return t('运维与值守', 'Ops');
    case 'personal': return t('个人效率', 'Personal');
  }
}

export type BotSettingsTab = 'model' | 'soul' | 'skills' | 'capabilities' | 'schedules' | 'vault';

const STUDIO_TABS: { id: BotSettingsTab; label: string }[] = [
  { id: 'model', label: '模型' },
  { id: 'soul', label: '人设' },
  { id: 'skills', label: '技能' },
  { id: 'capabilities', label: '工具扩展' },
  { id: 'schedules', label: '定时任务' },
  { id: 'vault', label: '密码凭据' },
];

type DraftProblem = 'conflict' | 'unconfirmed';

interface DraftState<Config, Value> {
  baseline: Config | null;
  draft: Value | null;
  problem: DraftProblem | null;
  saving: boolean;
}

/** 关闭抽屉后，草稿、CAS 基线和进行中的保存仍属于原智能体。 */
function createDraftCache<Config, Value>() {
  const empty: DraftState<Config, Value> = { baseline: null, draft: null, problem: null, saving: false };
  const entries = new Map<string, DraftState<Config, Value>>();
  const listeners = new Map<string, Set<() => void>>();
  return {
    get: (key: string) => entries.get(key) ?? empty,
    set(key: string, value: DraftState<Config, Value>) {
      entries.set(key, value);
      listeners.get(key)?.forEach(listener => listener());
    },
    subscribe(key: string, listener: () => void) {
      const subscribers = listeners.get(key) ?? new Set<() => void>();
      listeners.set(key, subscribers);
      subscribers.add(listener);
      return () => {
        subscribers.delete(listener);
        if (!subscribers.size) listeners.delete(key);
      };
    },
  };
}

function cacheKey(identity: DesktopIdentity, botId: string): string {
  return JSON.stringify([identity.profileId, identity.kind, identity.targetDeviceId, botId]);
}

function isCurrent(api: DesktopPanelApi, identity: DesktopIdentity): boolean {
  const current = api.identity;
  return api.transportConnected && !!current &&
    current.profileId === identity.profileId && current.kind === identity.kind &&
    current.targetDeviceId === identity.targetDeviceId && current.generation === identity.generation;
}

interface EditorResource<Config extends { revision: string | number }, Value> {
  label: string;
  cache: ReturnType<typeof createDraftCache<Config, Value>>;
  read(api: DesktopPanelApi, identity: DesktopIdentity, botId: string): Promise<Config>;
  write(api: DesktopPanelApi, identity: DesktopIdentity, botId: string, baseline: Config, value: Value): Promise<Config>;
  valueOf(config: Config): Value;
  equal(a: Value, b: Value): boolean;
  savedMessage: string;
}

const soulResource: EditorResource<BotSoul, string> = {
  label: '人设',
  cache: createDraftCache<BotSoul, string>(),
  read: (api, identity, botId) => api.call(identity, 'getBotSoul', { botId }),
  write: (api, identity, botId, baseline, text) =>
    api.call(identity, 'setBotSoul', { botId, input: { expectedRevision: baseline.revision, text } }),
  valueOf: config => config.text,
  equal: (a, b) => a === b,
  savedMessage: '✓ 人设已保存，下一次对话生效。',
};

function useSettingsEditor<Config extends { revision: string | number }, Value>(
  resource: EditorResource<Config, Value>,
  api: DesktopPanelApi,
  botId: string,
  key: string,
  active: boolean,
) {
  const { cache } = resource;
  const generation = api.identity?.generation;
  const online = api.transportConnected;
  const subscribe = useCallback((listener: () => void) => cache.subscribe(key, listener), [cache, key]);
  const getSnapshot = useCallback(() => cache.get(key), [cache, key]);
  const state = useSyncExternalStore(subscribe, getSnapshot);
  const readRef = useRef<{ generation: number } | null>(null);
  const alive = useRef(false);
  const [reading, setReading] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const loading = reading !== null && reading === generation;

  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      readRef.current = null;
    };
  }, []);

  const load = useCallback(async (adopt: boolean): Promise<void> => {
    const id = api.identity;
    const original = cache.get(key);
    if (!id || !api.transportConnected || cacheKey(id, botId) !== key ||
      original.saving || readRef.current?.generation === id.generation) return;
    const read = { generation: id.generation };
    readRef.current = read;
    const current = () => readRef.current === read && isCurrent(api, id) && cache.get(key) === original;
    setReading(id.generation);
    setError(null);
    setNotice(null);
    try {
      const next = await resource.read(api, id, botId);
      if (!current()) return;
      const keepDraft = !adopt && original.draft !== null;
      const resolved = keepDraft && !original.problem &&
        resource.equal(original.draft!, resource.valueOf(next)) ? null : original.draft;
      cache.set(key, { baseline: next, draft: keepDraft ? resolved : null, problem: null, saving: false });
    } catch (failure) {
      if (alive.current && readRef.current === read && isCurrent(api, id)) {
        setError(`读取${resource.label}失败：${toError(failure).message}`);
      }
    } finally {
      if (readRef.current === read) {
        readRef.current = null;
        if (alive.current) setReading(null);
      }
    }
  }, [api, botId, cache, key, resource]);

  useEffect(() => {
    if (active && online && !state.saving) void load(false);
  }, [active, generation, online, state.saving, load]);

  function update(transform: (previous: Value) => Value | null): void {
    const current = cache.get(key);
    if (!current.baseline || current.saving) return;
    const baseValue = resource.valueOf(current.baseline);
    const nextDraft = transform(current.draft ?? baseValue);
    setError(null);
    setNotice(null);
    cache.set(key, {
      ...current,
      draft: nextDraft !== null && !resource.equal(nextDraft, baseValue) ? nextDraft : null,
    });
  }

  async function save(): Promise<void> {
    const id = api.identity;
    const { baseline, draft, problem, saving } = cache.get(key);
    if (!id || !isCurrent(api, id) || !baseline || draft === null || saving) return;
    const inFlight = { baseline, draft, problem, saving: true };
    cache.set(key, inFlight);
    setError(null);
    setNotice(null);
    try {
      const next = await resource.write(api, id, botId, baseline, draft);
      if (cache.get(key) !== inFlight) return;
      if (!isCurrent(api, id)) {
        cache.set(key, { ...inFlight, problem: 'unconfirmed', saving: false });
        return;
      }
      cache.set(key, { baseline: next, draft: null, problem: null, saving: false });
      if (alive.current) setNotice(resource.savedMessage);
    } catch (failure) {
      if (cache.get(key) !== inFlight) return;
      const err = toError(failure);
      const conflict = err.code === 'REQUEST_CONFLICT' || err.code === 'REVISION_CONFLICT';
      const nextProblem = conflict ? 'conflict' :
        err.outcome === 'unconfirmed' && err.code !== 'RUNTIME_BUSY' ? 'unconfirmed' : null;
      cache.set(key, { ...inFlight, problem: nextProblem, saving: false });
      if (alive.current && isCurrent(api, id) && !nextProblem) {
        setError(err.code === 'RUNTIME_BUSY'
          ? '智能体正忙。草稿已保留，任务结束后可重试。'
          : `保存${resource.label}失败，草稿已保留。${err.message}`);
      }
    }
  }

  return { ...state, loading, error, notice, setError, load, update, save, busy: loading || state.saving };
}

function soulBytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

type ModelWithOptionalProvider = ModelCatalogEntry & {
  providerName?: string;
  available?: boolean;
};

function providerOfModel(model: ModelWithOptionalProvider | undefined, modelRef?: string | null): string | null {
  if (model?.providerName && model.providerName.trim()) return model.providerName.trim();
  const ref = model?.modelRef ?? modelRef ?? '';
  const slash = ref.indexOf('/');
  return slash > 0 ? ref.slice(0, slash) : null;
}

function resolveCodemodeChoice(sel: CenterModelSelection): CodeModeChoice {
  if (sel.codemodeOnly === true) return 'only';
  if (sel.codemode === true) return 'hybrid';
  if (sel.codemode === false && sel.codemodeOnly === false) return 'standard';
  return 'inherit';
}

function BotModelSection({
  api,
  identity,
  botId,
  online,
  onOpenCenterAdmin,
  onModelSaved,
}: {
  api: DesktopPanelApi;
  identity: DesktopIdentity | null;
  botId: string;
  online: boolean;
  onOpenCenterAdmin?: (tab?: CenterAdminTab) => void;
  onModelSaved?: (config: CenterBotModelConfig) => void;
}) {
  const [config, setConfig] = useState<CenterBotModelConfig | null>(null);
  const [catalog, setCatalog] = useState<CenterModelPicker | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedOk, setSavedOk] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [customMode, setCustomMode] = useState(false);

  const sourceRef = useRef<symbol | null>(null);
  if (!sourceRef.current) sourceRef.current = Symbol('ModelStudioPanel');
  const aliveRef = useRef(true);
  const configRef = useRef<CenterBotModelConfig | null>(null);
  const saveChainRef = useRef(Promise.resolve());
  const savedTimerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      clearTimeout(savedTimerRef.current);
    };
  }, []);

  const loadAll = useCallback(async () => {
    if (!identity || !online || !isCurrent(api, identity)) return;
    setLoading(true);
    setError(null);
    try {
      const [cfg, cat] = await Promise.all([
        api.broker(identity, 'center_bot_model_get', { deviceId: identity.targetDeviceId, botId }),
        api.broker(identity, 'center_model_picker_get', {}),
      ]);
      if (!aliveRef.current || !isCurrent(api, identity)) return;
      configRef.current = cfg;
      setConfig(cfg);
      setCatalog(cat);
      setCustomMode(typeof cfg.overrides.modelRef === 'string' && cfg.overrides.modelRef.length > 0);
    } catch (failure) {
      if (!aliveRef.current) return;
      setError(toError(failure).message);
    } finally {
      if (aliveRef.current) setLoading(false);
    }
  }, [api, identity, botId, online]);

  const generation = identity?.generation;
  useEffect(() => {
    void loadAll();
  }, [loadAll, generation]);

  useEffect(() => {
    return subscribeBotModelConfigChange((event) => {
      if (!aliveRef.current || event.source === sourceRef.current) return;
      if (event.kind === 'stars') {
        setCatalog((prev) => (prev ? { ...prev, starredModels: event.starredModels } : prev));
        return;
      }
      if (event.kind === 'all') {
        void loadAll();
        return;
      }
      if (!identity || event.deviceId !== identity.targetDeviceId || event.botId !== botId) return;
      if (event.config) {
        const nextCfg = event.config as CenterBotModelConfig;
        configRef.current = nextCfg;
        setConfig(nextCfg);
        setCustomMode(typeof nextCfg.overrides.modelRef === 'string' && nextCfg.overrides.modelRef.length > 0);
      } else {
        void loadAll();
      }
    });
  }, [identity, botId, loadAll]);

  const commitOverrides = (transform: (current: CenterModelSelection) => CenterModelSelection) => {
    if (!identity || !online || !configRef.current) return;
    setError(null);
    setSaving(true);
    setSavedOk(false);
    saveChainRef.current = saveChainRef.current.then(async () => {
      const currentCfg = configRef.current;
      if (!currentCfg || !isCurrent(api, identity)) return;
      const nextValue = transform({ ...currentCfg.overrides });
      try {
        const updated = await api.broker(identity, 'center_bot_model_set', {
          deviceId: identity.targetDeviceId,
          botId,
          expectedRevision: currentCfg.revision,
          value: nextValue,
        });
        if (!aliveRef.current || !isCurrent(api, identity)) return;
        configRef.current = updated;
        setConfig(updated);
        onModelSaved?.(updated);
        publishBotModelConfigChange({
          kind: 'bot',
          deviceId: identity.targetDeviceId,
          botId,
          config: updated,
          source: sourceRef.current ?? undefined,
        });
        setSavedOk(true);
        clearTimeout(savedTimerRef.current);
        savedTimerRef.current = window.setTimeout(() => {
          if (aliveRef.current) setSavedOk(false);
        }, 1800);
      } catch (failure) {
        if (!aliveRef.current) return;
        const err = toError(failure);
        setError(err.message);
        if (err.code === 'REVISION_CONFLICT' || err.code === 'REQUEST_CONFLICT') {
          await loadAll();
        }
      } finally {
        if (aliveRef.current) setSaving(false);
      }
    });
  };

  if (loading && !config) {
    return <div className="metadata">正在读取模型配置…</div>;
  }

  if (!config) {
    return (
      <div className="studio-empty-state">
        {error ? (
          <div className="error-banner" role="alert">
            <span>读取模型配置失败：{error}，请确认连接正常后重试。</span>
            <button type="button" onClick={() => void loadAll()}>重试读取</button>
          </div>
        ) : (
          <p className="metadata">暂未获取到模型配置。</p>
        )}
      </div>
    );
  }

  const models = (catalog?.models ?? []) as ModelWithOptionalProvider[];
  const globalRef = config.global.modelRef ?? null;
  const globalEntry = globalRef ? models.find((m) => m.modelRef === globalRef) : undefined;
  const globalProvider = providerOfModel(globalEntry, globalRef);
  const globalDisplay = globalEntry?.name || globalRef || '未设置全局默认';

  const hasBotOverride = typeof config.overrides.modelRef === 'string' && config.overrides.modelRef.length > 0;
  const isCustom = customMode || hasBotOverride;

  const effectiveRef = config.effective.modelRef ?? globalRef;
  const effectiveEntry = effectiveRef ? models.find((m) => m.modelRef === effectiveRef) : undefined;
  const effectiveProvider = providerOfModel(effectiveEntry, effectiveRef);
  const effectiveDisplay = effectiveEntry?.name || effectiveRef || '暂未配置可用模型';
  const effectiveUnavailable = effectiveEntry?.available === false;
  const effectiveDotClass = !effectiveRef ? 'is-idle' : effectiveUnavailable ? 'is-warn' : 'is-ok';
  const supportsReasoning = effectiveEntry ? effectiveEntry.reasoning === true : false;
  const codemodeChoice = resolveCodemodeChoice(config.overrides);

  const selectFollowGlobal = () => {
    setCustomMode(false);
    if (config.overrides.modelRef !== undefined) {
      commitOverrides((prev) => {
        const next = { ...prev };
        delete next.modelRef;
        return next;
      });
    }
  };

  const selectCustomMode = () => {
    setCustomMode(true);
  };

  const selectModelRef = (modelRef: string) => {
    setCustomMode(true);
    commitOverrides((prev) => ({ ...prev, modelRef }));
  };

  const selectThinking = (level: string | undefined) => {
    commitOverrides((prev) => {
      const next = { ...prev };
      if (level === undefined) delete next.thinkingLevel;
      else next.thinkingLevel = level;
      return next;
    });
  };

  const selectCodemode = (choice: CodeModeChoice) => {
    commitOverrides((prev) => {
      const next = { ...prev };
      if (choice === 'inherit') {
        delete next.codemode;
        delete next.codemodeOnly;
      } else if (choice === 'standard') {
        next.codemode = false;
        next.codemodeOnly = false;
      } else if (choice === 'hybrid') {
        next.codemode = true;
        next.codemodeOnly = false;
      } else {
        next.codemode = true;
        next.codemodeOnly = true;
      }
      return next;
    });
  };

  const botOverrideEntry = hasBotOverride
    ? models.find((m) => m.modelRef === config.overrides.modelRef)
    : undefined;
  const botOverrideDisplay = hasBotOverride
    ? (botOverrideEntry?.name || config.overrides.modelRef || '')
    : '从已配置服务商中任选';

  return (
    <div className="bot-model-panel">
      <div className="bot-model-status-bar" role="status" aria-label="当前生效模型">
        <div className="bot-studio-model-summary">
          <span className="metadata" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <span className={`ui-status-dot ${effectiveDotClass}`} aria-hidden="true" />
            <span>当前生效模型</span>
            {effectiveProvider ? (
              <>
                <span aria-hidden="true">·</span>
                <span>{effectiveProvider}</span>
              </>
            ) : null}
          </span>
          <strong style={{ display: 'inline-flex', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
            <span>{effectiveDisplay}</span>
            {!hasBotOverride && effectiveRef ? <span className="bot-model-default-badge" style={{ marginLeft: 0 }}>默认</span> : null}
            {effectiveUnavailable ? (
              <span
                className="bot-model-default-badge"
                style={{ marginLeft: 0, color: 'var(--warn)', borderColor: 'var(--warn-line)' }}
              >
                不可用
              </span>
            ) : null}
          </strong>
        </div>
        <div className="bot-model-save-indicator" aria-live="polite">
          {saving && <span className="metadata">保存中…</span>}
          {!saving && savedOk && <span className="status online">✓ 已保存</span>}
        </div>
      </div>

      {error && (
        <div className="error-banner" role="alert">
          <span>保存模型设置失败：{error}，请重试或重新选择模型。</span>
          <button type="button" onClick={() => setError(null)}>关闭提示</button>
        </div>
      )}

      {catalog && models.length === 0 ? (
        <div className="bot-model-empty-card">
          <p className="metadata">中心尚未添加可用模型服务商，请先配置服务商后再选择模型。</p>
          {onOpenCenterAdmin && (
            <button type="button" className="primary-button" onClick={() => onOpenCenterAdmin('providers')}>
              去中心管理配置服务商 →
            </button>
          )}
        </div>
      ) : (
        <>
          <div className="bot-studio-field">
            <span className="bot-studio-field-label">模型来源</span>
            <div className="bot-model-mode-cards" role="radiogroup" aria-label="模型来源">
              <button
                type="button"
                role="radio"
                aria-checked={!isCustom}
                className={'bot-model-mode-card' + (!isCustom ? ' active' : '')}
                disabled={!online}
                onClick={selectFollowGlobal}
              >
                <strong>跟随全局默认</strong>
                <span className="metadata">
                  {globalProvider && globalEntry ? `${globalDisplay} · ${globalProvider}` : globalDisplay}
                </span>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={isCustom}
                className={'bot-model-mode-card' + (isCustom ? ' active' : '')}
                disabled={!online}
                onClick={selectCustomMode}
              >
                <strong>为此智能体指定模型</strong>
                <span className="metadata">{botOverrideDisplay}</span>
              </button>
            </div>
          </div>

          {isCustom && catalog && identity && (
            <div className="bot-model-picker-wrap bs-inline-panel">
              <ModelPicker
                catalog={catalog}
                api={api}
                identity={identity}
                value={config.overrides.modelRef ?? null}
                onChange={selectModelRef}
                onStarsChange={(starredModels) => {
                  setCatalog((prev) => (prev ? { ...prev, starredModels } : prev));
                  publishBotModelConfigChange({ kind: 'stars', starredModels, source: sourceRef.current ?? undefined });
                }}
                disabled={!online}
                onOpenCenterAdmin={onOpenCenterAdmin ? () => onOpenCenterAdmin('providers') : undefined}
              />
            </div>
          )}

          {supportsReasoning && (
            <div
              className="bot-studio-field"
              style={{ borderTop: '1px solid var(--line-subtle)', paddingTop: 'var(--space-3)' }}
            >
              <span className="bot-studio-field-label">思考强度</span>
              <div className="bot-studio-choices" role="radiogroup" aria-label="思考强度">
                {THINKING_CHOICES.map((choice) => {
                  const active = choice.value === undefined
                    ? config.overrides.thinkingLevel === undefined
                    : config.overrides.thinkingLevel === choice.value;
                  return (
                    <button
                      key={choice.label}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      className={`bot-studio-choice${active ? ' active' : ''}`}
                      disabled={!online}
                      onClick={() => selectThinking(choice.value)}
                    >
                      {choice.label}
                    </button>
                  );
                })}
              </div>
              <span className="hint">档位越高思考越深入，响应耗时也会相应增加。</span>
            </div>
          )}

          <div style={{ borderTop: '1px solid var(--line-subtle)', paddingTop: 'var(--space-3)' }}>
            <details className="bot-studio-disclosure">
              <summary>高级工具调用方式</summary>
              <div className="bot-model-advanced-radios" role="radiogroup" aria-label="高级工具调用方式">
                {CODEMODE_CHOICES.map((choice) => (
                  <label key={choice.id} className={'bot-model-radio-row' + (codemodeChoice === choice.id ? ' active' : '')}>
                    <input
                      type="radio"
                      name={`codemode-${botId}`}
                      checked={codemodeChoice === choice.id}
                      disabled={!online}
                      onChange={() => selectCodemode(choice.id)}
                    />
                    <span className="bot-model-radio-copy">
                      <strong>{choice.label}</strong>
                      <span className="metadata">{choice.desc}</span>
                    </span>
                  </label>
                ))}
              </div>
            </details>
          </div>
        </>
      )}
    </div>
  );
}

interface BotSettingsProps {
  api: DesktopPanelApi;
  botId: string;
  botName?: string;
  hostLabel: string;
  hostPlatform?: string;
  tab?: BotSettingsTab;
  /** 由外层工作台抽屉控制；true 时直接展示内容。 */
  open?: boolean;
  onOpenChange?: (next: boolean) => void;
  onOpenCenterAdmin?: (tab?: CenterAdminTab) => void;
  onOpenBrowser?: () => void;
  onModelSaved?: (config: CenterBotModelConfig) => void;
}

export function BotSettings(props: BotSettingsProps) {
  const identity = props.api.identity;
  const key = identity ? cacheKey(identity, props.botId) : '';
  return props.open ? <BotSettingsSession key={key} draftKey={key} {...props} /> : null;
}

function BotSettingsSession({
  api,
  botId,
  botName,
  hostLabel,
  hostPlatform,
  tab,
  draftKey: key,
  onOpenCenterAdmin,
  onOpenBrowser,
  onModelSaved,
}: BotSettingsProps & { draftKey: string }) {
  const identity = api.identity;
  const online = api.transportConnected;
  const botPanelIdentityKey = JSON.stringify([key, identity?.generation]);
  const callBotPanel = useCallback(<M extends 'vaultControl'>(
    method: M,
    params: RemoteControlMethodMap[M]['params'],
  ) => {
    if (!identity || !isCurrent(api, identity)) return Promise.reject({ code: 'NOT_CONNECTED' });
    return api.call(identity, method, params);
  }, [api, identity]);
  const callVault = useCallback<VaultCall>((input) => callBotPanel('vaultControl', input), [callBotPanel]);

  const t = useText();
  const [localTab, setLocalTab] = useState<BotSettingsTab>('model');
  const [soulMode, setSoulMode] = useState<'edit' | 'preview'>('edit');
  const [presets, setPresets] = useState<CenterBotPreset[]>([]);
  const [presetCategory, setPresetCategory] = useState<SoulPresetCategoryFilter>('all');
  const [selectedPresetId, setSelectedPresetId] = useState('');
  const [confirmApplyPreset, setConfirmApplyPreset] = useState<CenterBotPreset | null>(null);
  const studioTab = tab ?? localTab;
  const soulEditor = useSettingsEditor(soulResource, api, botId, key, studioTab === 'soul');
  const soulInputId = useId();

  const generation = identity?.generation;
  useEffect(() => {
    if (!identity || !online || !isCurrent(api, identity)) {
      setPresets([]);
      setConfirmApplyPreset(null);
      return;
    }
    if (studioTab !== 'soul') return;
    let active = true;
    void api.broker(identity, 'center_bot_presets_get', {}).then(
      (res) => {
        if (!active || !isCurrent(api, identity)) return;
        setPresets(Array.isArray(res?.presets) ? res.presets : []);
      },
      () => {
        if (active) setPresets([]);
      },
    );
    return () => {
      active = false;
    };
  }, [api, identity, generation, online, studioTab]);

  const availablePresets = useMemo(
    () => (identity && online ? presets : []),
    [identity, online, presets],
  );
  const filteredPresets = useMemo(
    () => (presetCategory === 'all'
      ? availablePresets
      : availablePresets.filter((preset) => preset.category === presetCategory)),
    [availablePresets, presetCategory],
  );
  const activePreset = useMemo(
    () => filteredPresets.find((preset) => preset.id === selectedPresetId) ?? filteredPresets[0] ?? null,
    [filteredPresets, selectedPresetId],
  );

  const soul = soulEditor.baseline;
  const soulValue = soulEditor.draft ?? soul?.text ?? '';
  const soulDirty = soulEditor.draft !== null;
  const currentBytes = soulBytes(soulValue);
  const byteOverLimit = currentBytes > SOUL_MAX_BYTES;
  const byteWarn = !byteOverLimit && currentBytes > SOUL_MAX_BYTES * 0.85;

  useDirtyForm(soulDirty);

  function insertSoulSnippet(snippet: string): void {
    setSoulMode('edit');
    soulEditor.update((text) => {
      if (!text) return snippet;
      const separator = text.endsWith('\n\n') ? '' : text.endsWith('\n') ? '\n' : '\n\n';
      return text + separator + snippet;
    });
  }

  function applyPresetToSoulDraft(preset: CenterBotPreset): void {
    setSoulMode('edit');
    soulEditor.update(() => preset.soul);
  }

  function handleApplyPresetClick(): void {
    if (!activePreset || soulEditor.busy) return;
    if (soulDirty) {
      setConfirmApplyPreset(activePreset);
      return;
    }
    applyPresetToSoulDraft(activePreset);
  }

  return (
    <section className="bot-studio" aria-label="智能体配置">
      {tab === undefined || studioTab === 'soul' ? (
        <div
          className="bot-studio-head"
          style={studioTab === 'soul' && tab !== undefined
            ? { paddingBottom: 'var(--space-2)', borderBottom: '1px solid var(--line-subtle)' }
            : undefined}
        >
          {tab === undefined ? (
            <div className="pill-tabs bot-studio-tabs" role="tablist" aria-label="智能体设置页签">
              {STUDIO_TABS.map((item) => {
                const dirty = item.id === 'soul' && soulDirty;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="tab"
                    aria-selected={studioTab === item.id}
                    className={studioTab === item.id ? 'active' : undefined}
                    onClick={() => setLocalTab(item.id)}
                  >
                    {item.label}{dirty ? <span aria-hidden="true" title="有未保存修改"> ●</span> : null}
                  </button>
                );
              })}
            </div>
          ) : (
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0, flexWrap: 'wrap' }}>
              <label htmlFor={soulInputId} style={{ fontSize: 14, fontWeight: 650, color: 'var(--text)' }}>
                人设 (SOUL.md)
              </label>
              {soulDirty ? (
                <span
                  role="status"
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    padding: '1px 8px',
                    borderRadius: 'var(--radius-full)',
                    fontSize: 'var(--text-xs)',
                    fontWeight: 600,
                    color: 'var(--warn)',
                    background: 'var(--warn-soft)',
                    border: '1px solid var(--warn-line)',
                    whiteSpace: 'nowrap',
                    flexShrink: 0,
                  }}
                >
                  有未保存修改
                </span>
              ) : null}
            </div>
          )}

          {studioTab === 'soul' ? (
            <div className="bot-studio-actions" style={{ flexWrap: 'nowrap' }}>
              <button
                type="button"
                className="pill-button"
                onClick={() => void soulEditor.load(false)}
                disabled={!online || soulEditor.busy}
              >
                <RefreshCw size={13} aria-hidden="true" />
                {soulEditor.loading ? '读取中…' : '重新读取'}
              </button>
              {soulEditor.draft !== null || soulEditor.problem ? (
                <button
                  type="button"
                  className={`pill-button ${soulEditor.problem ? 'warn' : ''}`}
                  style={soulEditor.problem
                    ? { color: 'var(--warn)', borderColor: 'var(--warn-line)', background: 'var(--warn-soft)' }
                    : undefined}
                  onClick={() => void soulEditor.load(true)}
                  disabled={!online || soulEditor.busy}
                >
                  采用远端设置
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {!online && studioTab !== 'skills' ? (
        <div className="status">当前连接已断开：仅显示已读取的内容，重新连接后可保存修改。</div>
      ) : null}

      {studioTab === 'soul' && soulEditor.error ? (
        <div className="error-banner" role="alert">
          <span>{soulEditor.error}</span>
          <button type="button" onClick={() => soulEditor.setError(null)}>关闭提示</button>
        </div>
      ) : null}
      {studioTab === 'soul' && soulEditor.notice ? <div className="status online">{soulEditor.notice}</div> : null}
      {studioTab === 'soul' && soulEditor.problem ? (
        <div className="bot-studio-lock" role="status">
          {soulEditor.problem === 'conflict' ? '远端人设已在其他位置更新。' : '上次人设保存回执待核对。'}
          本地草稿已保留；如需同步远端最新版本请点击「采用远端设置」。
        </div>
      ) : null}

      {studioTab === 'model' ? (
        <div role="tabpanel" aria-label="模型设置" style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-3)', minWidth: 0 }}>
          <BotModelSection
            api={api}
            identity={identity}
            botId={botId}
            online={online}
            onOpenCenterAdmin={onOpenCenterAdmin}
            onModelSaved={onModelSaved}
          />
        </div>
      ) : null}

      {studioTab === 'soul' ? (
        <div role="tabpanel" aria-label="人设 (SOUL.md)" style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-3)', minWidth: 0 }}>
          <div className="studio-card-header">
            {tab === undefined ? (
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0, flexWrap: 'wrap' }}>
                <label htmlFor={soulInputId}>人设 (SOUL.md)</label>
                {soulDirty ? (
                  <span
                    role="status"
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      padding: '1px 8px',
                      borderRadius: 'var(--radius-full)',
                      fontSize: 'var(--text-xs)',
                      fontWeight: 600,
                      color: 'var(--warn)',
                      background: 'var(--warn-soft)',
                      border: '1px solid var(--warn-line)',
                      whiteSpace: 'nowrap',
                      flexShrink: 0,
                    }}
                  >
                    有未保存修改
                  </span>
                ) : null}
              </div>
            ) : (
              <span className="metadata">
                {soul ? `${currentBytes.toLocaleString()} / ${SOUL_MAX_BYTES.toLocaleString()} 字节` : 'SOUL.md'}
              </span>
            )}
            <div className="bot-studio-choices" role="tablist" aria-label="人设模式">
              <button
                type="button"
                role="tab"
                aria-selected={soulMode === 'edit'}
                className={`bot-studio-choice${soulMode === 'edit' ? ' active' : ''}`}
                onClick={() => setSoulMode('edit')}
              >
                编辑
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={soulMode === 'preview'}
                className={`bot-studio-choice${soulMode === 'preview' ? ' active' : ''}`}
                onClick={() => setSoulMode('preview')}
              >
                Markdown 预览
              </button>
            </div>
          </div>
          {soul ? (
            <>
              {soulMode === 'edit' ? (
                <textarea
                  id={soulInputId}
                  className="soul-textarea"
                  value={soulValue}
                  rows={11}
                  spellCheck={false}
                  placeholder="写下这个智能体的职责、沟通风格与边界准则（支持 Markdown）。"
                  disabled={soulEditor.busy}
                  onChange={(event) => soulEditor.update(() => event.target.value)}
                />
              ) : (
                <div className="soul-preview-box">
                  <Markdown
                    text={soulValue.trim() ? soulValue : '_尚未编写人设内容，可切回「编辑」添加。_'}
                    onOpenLink={(href) => void openCenterManagement(href)}
                  />
                </div>
              )}

              {byteOverLimit ? (
                <p className="error-banner" role="alert">
                  人设内容已超过 64 KiB 上限（当前 {currentBytes.toLocaleString()} / {SOUL_MAX_BYTES.toLocaleString()} 字节），请精简后再保存。
                </p>
              ) : byteWarn ? (
                <p className="hint" role="status">
                  人设内容接近 64 KiB 上限（当前 {currentBytes.toLocaleString()} / {SOUL_MAX_BYTES.toLocaleString()} 字节）。
                </p>
              ) : null}

              <ActionBar align="end" style={{ flexWrap: 'nowrap' }}>
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => soulEditor.update(() => null)}
                  disabled={!soulDirty || soulEditor.busy || !!soulEditor.problem}
                >
                  放弃修改
                </button>
                <button
                  type="button"
                  className="primary-button"
                  onClick={() => {
                    if (!byteOverLimit) void soulEditor.save();
                  }}
                  disabled={!online || !soulDirty || soulEditor.busy || !!soulEditor.problem || byteOverLimit}
                >
                  {soulEditor.saving ? '保存中…' : '保存人设'}
                </button>
              </ActionBar>

              {soulMode === 'edit' && (
                <div style={{ borderTop: '1px solid var(--line-subtle)', paddingTop: 'var(--space-3)' }}>
                  <details className="bot-studio-disclosure">
                    <summary>插入常用人设片段</summary>
                    <div className="soul-snippet-bar">
                      {SOUL_SNIPPETS.map((snippet) => (
                        <button
                          key={snippet.id}
                          type="button"
                          className="snippet-chip"
                          disabled={soulEditor.busy}
                          onClick={() => insertSoulSnippet(snippet.content)}
                        >
                          {t(snippet.zh, snippet.en)}
                        </button>
                      ))}
                    </div>
                  </details>
                </div>
              )}
              {availablePresets.length > 0 && (
                <div style={{ borderTop: '1px solid var(--line-subtle)', paddingTop: 'var(--space-3)' }}>
                  <details className="bot-studio-disclosure">
                    <summary>{t('套用内置模板', 'Apply built-in preset')}</summary>
                    <div className="soul-preset-panel">
                      <div className="bot-studio-choices" role="group" aria-label={t('模板分类', 'Preset categories')}>
                        {(['all', ...BOT_PRESET_CATEGORIES] as SoulPresetCategoryFilter[]).map((cat) => {
                          const active = presetCategory === cat;
                          return (
                            <button
                              key={cat}
                              type="button"
                              aria-pressed={active}
                              className={`bot-studio-choice${active ? ' active' : ''}`}
                              disabled={soulEditor.busy}
                              onClick={() => setPresetCategory(cat)}
                            >
                              {soulPresetCategoryLabel(cat, t)}
                            </button>
                          );
                        })}
                      </div>
                      <div className="soul-preset-list" role="listbox" aria-label={t('选择内置模板', 'Select built-in preset')}>
                        {filteredPresets.map((preset) => {
                          const selected = activePreset?.id === preset.id;
                          return (
                            <button
                              key={preset.id}
                              type="button"
                              role="option"
                              aria-selected={selected}
                              className={`bot-studio-model-row soul-preset-row${selected ? ' active' : ''}`}
                              disabled={soulEditor.busy}
                              onClick={() => setSelectedPresetId(preset.id)}
                            >
                              <div className="soul-preset-row-head">
                                <span className="bot-studio-model-name">{preset.role}</span>
                                {preset.skills.length > 0 ? (
                                  <span className="bot-model-default-badge" style={{ marginLeft: 0 }}>
                                    {t(`${preset.skills.length} 项技能`, `${preset.skills.length} ${preset.skills.length === 1 ? 'skill' : 'skills'}`)}
                                  </span>
                                ) : null}
                              </div>
                              <span className="metadata">{preset.description}</span>
                            </button>
                          );
                        })}
                        {filteredPresets.length === 0 ? (
                          <span className="metadata">{t('该分类下暂无可用模板。', 'No presets in this category.')}</span>
                        ) : null}
                      </div>
                      {activePreset ? (
                        <div className="soul-preset-preview">
                          <div className="soul-preset-preview-skills">
                            <span className="metadata">{t('附带技能：', 'Included skills:')}</span>
                            {activePreset.skills.length > 0 ? (
                              activePreset.skills.map((skill) => {
                                const unavailable = !skill.enabled || !skill.installationId;
                                return (
                                  <span
                                    key={skill.packageId}
                                    className="bot-model-default-badge"
                                    style={unavailable
                                      ? { marginLeft: 0, color: 'var(--warn)', borderColor: 'var(--warn-line)' }
                                      : { marginLeft: 0 }}
                                    title={unavailable ? t('该技能在中心未全局启用', 'Not globally enabled in Center') : undefined}
                                  >
                                    {soulPresetSkillLabel(skill)}
                                    {unavailable ? t('（未全局启用）', ' (disabled)') : ''}
                                  </span>
                                );
                              })
                            ) : (
                              <span className="metadata">{t('无', 'None')}</span>
                            )}
                          </div>
                          <pre className="soul-preset-preview-text">{activePreset.soul.trim()}</pre>
                          <div className="soul-preset-preview-foot">
                            <span className="hint">
                              {t('附带技能不会自动修改，可在「技能」页签按需开关；填入草稿后需点击「保存人设」。', 'Skills are not changed automatically—toggle them in the Skills tab. Click Save after filling the draft.')}
                            </span>
                            <button
                              type="button"
                              className="secondary-button"
                              disabled={soulEditor.busy}
                              onClick={handleApplyPresetClick}
                            >
                              {t('填入草稿', 'Fill draft')}
                            </button>
                          </div>
                        </div>
                      ) : null}
                    </div>
                  </details>
                </div>
              )}
              <p className="hint">人设保存在设备本地 SOUL.md，将在下一次对话请求时生效。</p>
            </>
          ) : (
            <div className="metadata">{soulEditor.loading ? '正在读取人设…' : '尚未加载人设'}</div>
          )}
          <ConfirmDialog
            open={confirmApplyPreset !== null && availablePresets.length > 0}
            title={t('覆盖当前人设草稿？', 'Replace current SOUL draft?')}
            description={
              confirmApplyPreset
                ? t(`当前人设有未保存修改。将用模板「${confirmApplyPreset.role}」的内容替换草稿（不会自动保存，需点击「保存人设」生效）。`, `You have unsaved SOUL edits. Replace the draft with "${confirmApplyPreset.role}"? It will not auto-save—click Save to apply.`)
                : ''
            }
            confirmLabel={t('填入草稿', 'Fill draft')}
            cancelLabel={t('取消', 'Cancel')}
            onCancel={() => setConfirmApplyPreset(null)}
            onConfirm={() => {
              if (confirmApplyPreset) {
                applyPresetToSoulDraft(confirmApplyPreset);
              }
              setConfirmApplyPreset(null);
            }}
          />
        </div>
      ) : null}

      {studioTab === 'skills' && identity ? (
        <div role="tabpanel" aria-label="技能 (Skills)" style={{ minWidth: 0 }}>
          <BotSkillsPage
            key={`${identity.targetDeviceId}\u0000${botId}`}
            api={api}
            identity={identity}
            deviceId={identity.targetDeviceId}
            botId={botId}
            botName={botName}
          />
        </div>
      ) : null}

      {studioTab === 'capabilities' && identity ? (
        <div role="tabpanel" aria-label="工具扩展 (MCP & 插件)" style={{ minWidth: 0 }}>
          <BotCapabilities
            key={`${identity.targetDeviceId}\u0000${botId}`}
            api={api}
            identity={identity}
            deviceId={identity.targetDeviceId}
            botId={botId}
            botName={botName}
            onOpenBrowser={onOpenBrowser}
            showTitle={false}
            onOpenCenterAdmin={() => onOpenCenterAdmin?.('capabilities')}
            onOpenCenterGoogle={onOpenCenterAdmin ? () => onOpenCenterAdmin('google') : undefined}
          />
        </div>
      ) : null}

      {studioTab === 'schedules' && identity ? (
        <div role="tabpanel" aria-label="定时任务" style={{ minWidth: 0 }}>
          <BotSchedules
            key={`${identity.targetDeviceId}\u0000${botId}`}
            api={api}
            identity={identity}
            botId={botId}
            hostPlatform={hostPlatform}
          />
        </div>
      ) : null}

      {studioTab === 'vault' ? (
        <div role="tabpanel" aria-label="密码凭据" style={{ minWidth: 0 }}>
          <VaultPanel
            identityKey={botPanelIdentityKey}
            botId={botId}
            deviceId={identity?.targetDeviceId}
            hostLabel={hostLabel}
            connected={online && !!identity}
            call={callVault}
            variant="desktop"
            onOpenGlobalVault={() => onOpenCenterAdmin?.('vault')}
          />
        </div>
      ) : null}
    </section>
  );
}
