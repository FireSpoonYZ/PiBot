import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

const vite = await createServer({
  root: fileURLToPath(new URL('../..', import.meta.url)),
  configFile: false,
  server: { middlewareMode: true, ws: false, watch: null },
  optimizeDeps: { noDiscovery: true },
  esbuild: { jsx: 'automatic' },
});
test.after(() => vite.close());

const { LanguageOverride } = await vite.ssrLoadModule('/web/src/ui.tsx');
const { ModelSettingsPage } = await vite.ssrLoadModule('/web/src/bot-settings/ModelSettingsPage.tsx');
const { ProvidersTab } = await vite.ssrLoadModule('/web/src/center-admin/ProvidersTab.tsx');
const { writeTabCache, clearCenterAdminCache } = await vite.ssrLoadModule('/web/src/center-admin/cache.ts');
const { BotModelPanel } = await vite.ssrLoadModule('/desktop/web/src/BotSettings.tsx');

const MODELS = {
  fourTier: {
    modelRef: 'openai/gpt-5-mini',
    name: 'GPT-5 Mini',
    reasoning: true,
    contextWindow: 128000,
    available: true,
    supportedThinkingLevels: ['off', 'low', 'medium', 'high'],
  },
  withMinimal: {
    modelRef: 'google/gemini-2.5-flash',
    name: 'Gemini 2.5 Flash',
    reasoning: true,
    contextWindow: 1000000,
    available: true,
    supportedThinkingLevels: ['off', 'minimal', 'low', 'medium', 'high'],
  },
  extended: {
    modelRef: 'anthropic/claude-opus-4-6',
    name: 'Claude Opus 4.6',
    reasoning: true,
    contextWindow: 200000,
    available: true,
    supportedThinkingLevels: ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
  },
  persistent: {
    modelRef: 'custom/persistent-reasoner',
    name: 'Persistent Reasoner',
    reasoning: true,
    contextWindow: 200000,
    available: true,
    supportedThinkingLevels: ['off', 'low', 'medium', 'high', 'xhigh', 'max', 'persistent'],
  },
  singleFixed: {
    modelRef: 'deepseek/deepseek-reasoner',
    name: 'DeepSeek Reasoner',
    reasoning: true,
    contextWindow: 64000,
    available: true,
    supportedThinkingLevels: ['high'],
  },
  minimalPlusOne: {
    modelRef: 'custom/legacy-or-high',
    name: 'Legacy Or High',
    reasoning: true,
    contextWindow: 128000,
    available: true,
    supportedThinkingLevels: ['minimal', 'high'],
  },
  noReasoning: {
    modelRef: 'openai/gpt-4o-mini',
    name: 'GPT-4o Mini',
    reasoning: false,
    contextWindow: 128000,
    available: true,
    supportedThinkingLevels: ['off'],
  },
};

const ALL_MODELS = Object.values(MODELS);

const DESKTOP_IDENTITY = {
  profileId: 'test-profile',
  kind: 'local',
  targetDeviceId: 'device-1',
  generation: 1,
};

const DESKTOP_API = {
  identity: DESKTOP_IDENTITY,
  transportConnected: true,
  call() {
    throw new Error('Unexpected desktop api.call during SSR render');
  },
  broker() {
    throw new Error('Unexpected desktop api.broker during SSR render');
  },
};

function createBotState({
  globalModelRef = MODELS.fourTier.modelRef,
  botModelRef,
  thinkingLevel,
  globalThinkingLevel,
  saving = false,
  busy = saving,
} = {}) {
  const overrides = {};
  if (botModelRef !== undefined) overrides.modelRef = botModelRef;
  if (thinkingLevel !== undefined) overrides.thinkingLevel = thinkingLevel;
  const globalSelection = { modelRef: globalModelRef };
  if (globalThinkingLevel !== undefined) globalSelection.thinkingLevel = globalThinkingLevel;

  return {
    loading: false,
    busy,
    saving,
    oauthRevoked: false,
    notConnected: false,
    config: {
      revision: 1,
      global: globalSelection,
      overrides,
      effective: {
        modelRef: botModelRef ?? globalModelRef,
        thinkingLevel: thinkingLevel ?? globalThinkingLevel ?? null,
      },
    },
    catalog: {
      defaultModel: globalModelRef,
      starredModels: [],
      models: ALL_MODELS,
      sync: { syncedAt: null, error: null },
    },
    draft: { ...overrides },
    error: '',
    notice: '',
    setError() {},
    dismissError() {},
    setStarredModels() {},
    async selectModelRef() { return undefined; },
    async selectThinkingLevel() { return undefined; },
    async selectToolMode() { return undefined; },
    async reload() {},
  };
}

function renderModelSettings(state, language = 'zh') {
  return renderToStaticMarkup(
    createElement(LanguageOverride, { value: language }, createElement(ModelSettingsPage, { state })),
  );
}

function renderDesktopBotModelPanel(state, language = 'zh') {
  return renderToStaticMarkup(
    createElement(
      LanguageOverride,
      { value: language },
      createElement(BotModelPanel, {
        state,
        api: DESKTOP_API,
        identity: DESKTOP_IDENTITY,
        botId: 'bot-1',
      }),
    ),
  );
}

function renderProvidersTab({ defaultModelRef, globalThinkingLevel, language = 'zh' }) {
  const scopeKey = `test-providers-${Math.random().toString(36).slice(2)}`;
  const globalSelection = defaultModelRef ? { modelRef: defaultModelRef } : {};
  if (globalThinkingLevel !== undefined) globalSelection.thinkingLevel = globalThinkingLevel;

  writeTabCache(scopeKey, 'providers', {
    providers: [{
      id: 'openai',
      name: 'OpenAI',
      baseUrl: 'https://api.openai.com/v1',
      api: 'openai-responses',
      credentialRef: 'cred-1',
      native: true,
      enabled: true,
      configured: true,
      revision: 1,
    }],
    picker: {
      defaultModel: defaultModelRef,
      starredModels: [],
      models: ALL_MODELS,
      sync: { syncedAt: null, error: null },
    },
    modelConfig: { global: globalSelection, revision: 1 },
    authByProvider: {},
  });

  try {
    return renderToStaticMarkup(
      createElement(LanguageOverride, { value: language }, createElement(ProvidersTab, { api: {}, cacheKey: scopeKey })),
    );
  } finally {
    clearCenterAdminCache(scopeKey);
  }
}

function extractSlider(html) {
  const tag = html.match(/<div\b[^>]*\brole="slider"[^>]*>/)?.[0];
  if (!tag) return null;
  const attr = (name) => tag.match(new RegExp(`\\b${name}="([^"]*)"`))?.[1];
  return {
    min: attr('aria-valuemin'),
    max: attr('aria-valuemax'),
    now: attr('aria-valuenow'),
    text: attr('aria-valuetext'),
    disabled: attr('aria-disabled'),
  };
}

function extractTickLevels(html) {
  return [...html.matchAll(/<span\b[^>]*class="tls-tick[^"]*"[^>]*>/g)]
    .map((m) => m[0].match(/\bdata-level="([^"]+)"/)?.[1])
    .filter(Boolean);
}

function extractScaleLabels(html) {
  return [...html.matchAll(/<button\b[^>]*class="tls-scale-btn[^"]*"[^>]*>([\s\S]*?)<\/button>/g)].map((m) =>
    m[1].replace(/<[^>]+>/g, '').trim(),
  );
}

function extractAutoButton(html) {
  const match = html.match(/<button\b([^>]*class="tls-auto-btn[^"]*"[^>]*)>([\s\S]*?)<\/button>/);
  if (!match) return null;
  const pressed = match[1].match(/\baria-pressed="(true|false)"/)?.[1];
  const text = match[2].replace(/<[^>]+>/g, '').trim();
  return { pressed, text };
}

function assertSingleThinkingHeading(html, expected = '思考强度') {
  const labels = [...html.matchAll(/<span\b[^>]*class="tls-label"[^>]*>([\s\S]*?)<\/span>/g)].map((m) =>
    m[1].replace(/<[^>]+>/g, '').trim(),
  );
  assert.deepEqual(labels, [expected]);
}

function assertNoMinimalText(html) {
  assert.doesNotMatch(html, /\bminimal\b/i, 'UI must never expose minimal');
  assert.doesNotMatch(html, /极低|极简/, 'UI must never expose 极低/极简');
}

test('ModelSettingsPage renders ThinkingLevelSlider across dynamic tiers, follow-global, adaptation, legacy minimal, single-fixed, and hidden non-reasoning', () => {
  // 6-tier extended with explicit override.
  const extendedHtml = renderModelSettings(createBotState({
    botModelRef: MODELS.extended.modelRef,
    thinkingLevel: 'xhigh',
    globalThinkingLevel: 'high',
  }));
  assert.match(extendedHtml, /class="bs-card bs-thinking-card"/);
  assert.doesNotMatch(extendedHtml, /bs-chips/);
  assert.doesNotMatch(extendedHtml, /bs-section-title/);
  assertSingleThinkingHeading(extendedHtml);
  assert.deepEqual(extractSlider(extendedHtml), {
    min: '0',
    max: '5',
    now: '4',
    text: '很高',
    disabled: undefined,
  });
  assert.deepEqual(extractTickLevels(extendedHtml), ['off', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(extractScaleLabels(extendedHtml), ['关闭', '最高']);
  assert.deepEqual(extractAutoButton(extendedHtml), { pressed: 'false', text: '跟随全局' });
  assert.match(extendedHtml, /class="tls-thumb"/);
  assertNoMinimalText(extendedHtml);

  // 7-tier persistent model.
  const persistentHtml = renderModelSettings(createBotState({
    botModelRef: MODELS.persistent.modelRef,
    thinkingLevel: 'persistent',
  }));
  assert.deepEqual(extractSlider(persistentHtml), {
    min: '0',
    max: '6',
    now: '6',
    text: '持续',
    disabled: undefined,
  });
  assert.deepEqual(extractTickLevels(persistentHtml), ['off', 'low', 'medium', 'high', 'xhigh', 'max', 'persistent']);
  assert.deepEqual(extractScaleLabels(persistentHtml), ['关闭', '持续']);
  assert.deepEqual(extractAutoButton(persistentHtml), { pressed: 'false', text: '跟随全局' });
  assertNoMinimalText(persistentHtml);

  // 4-tier following explicit global preference shows inherited thumb and active Follow global pill.
  const followGlobalHtml = renderModelSettings(createBotState({
    botModelRef: MODELS.fourTier.modelRef,
    globalThinkingLevel: 'high',
  }));
  assert.deepEqual(extractSlider(followGlobalHtml), {
    min: '0',
    max: '3',
    now: '3',
    text: '跟随全局 · 高',
    disabled: undefined,
  });
  assert.deepEqual(extractTickLevels(followGlobalHtml), ['off', 'low', 'medium', 'high']);
  assert.deepEqual(extractScaleLabels(followGlobalHtml), ['关闭', '低', '中', '高']);
  assert.deepEqual(extractAutoButton(followGlobalHtml), { pressed: 'true', text: '跟随全局' });
  assert.match(followGlobalHtml, /class="tls-root is-auto"/);
  assert.match(followGlobalHtml, /class="tls-thumb"/);
  assert.match(followGlobalHtml, /选择后立即生效。强度越高，响应越慢。/);

  // 4-tier adapted custom preference preserves notice and clamps resting thumb to 'high'.
  const adaptedHtml = renderModelSettings(createBotState({
    botModelRef: MODELS.fourTier.modelRef,
    thinkingLevel: 'max',
  }));
  assert.deepEqual(extractSlider(adaptedHtml), {
    min: '0',
    max: '3',
    now: '3',
    text: '高',
    disabled: undefined,
  });
  assert.deepEqual(extractTickLevels(adaptedHtml), ['off', 'low', 'medium', 'high']);
  assert.deepEqual(extractScaleLabels(adaptedHtml), ['关闭', '低', '中', '高']);
  assert.deepEqual(extractAutoButton(adaptedHtml), { pressed: 'false', text: '跟随全局' });
  assert.match(adaptedHtml, /已保留「最高」偏好，当前模型使用「高」/);

  // minimal+1 with legacy minimal stays interactive 1-stop slider without exposing minimal.
  const minimalPlusOneHtml = renderModelSettings(createBotState({
    botModelRef: MODELS.minimalPlusOne.modelRef,
    thinkingLevel: 'minimal',
  }));
  assert.deepEqual(extractSlider(minimalPlusOneHtml), {
    min: '0',
    max: '0',
    now: undefined,
    text: '旧设置',
    disabled: undefined,
  });
  assert.deepEqual(extractTickLevels(minimalPlusOneHtml), ['high']);
  assert.deepEqual(extractScaleLabels(minimalPlusOneHtml), ['高']);
  assert.deepEqual(extractAutoButton(minimalPlusOneHtml), { pressed: 'false', text: '跟随全局' });
  assert.doesNotMatch(minimalPlusOneHtml, /class="tls-thumb"/);
  assert.match(minimalPlusOneHtml, /旧设置/);
  assert.match(minimalPlusOneHtml, /当前保留了旧版思考强度设置，重新选择档位即可更新/);
  assertNoMinimalText(minimalPlusOneHtml);

  // Single-fixed read-only renders role="status" + 固定 pill and no slider.
  const fixedHtml = renderModelSettings(createBotState({ botModelRef: MODELS.singleFixed.modelRef }));
  assert.equal(extractSlider(fixedHtml), null);
  assert.match(fixedHtml, /role="status"[^>]*aria-label="思考强度"/);
  assertSingleThinkingHeading(fixedHtml);
  assert.match(fixedHtml, /class="tls-value">高<\/span>/);
  assert.match(fixedHtml, /class="tls-fixed-pill">固定<\/span>/);
  assert.match(fixedHtml, /当前模型仅支持「高」档位/);

  // Non-reasoning hides the entire thinking card.
  const noReasoningHtml = renderModelSettings(createBotState({ botModelRef: MODELS.noReasoning.modelRef }));
  assert.doesNotMatch(noReasoningHtml, /思考强度/);
  assert.doesNotMatch(noReasoningHtml, /bs-thinking-card/);
  assert.equal(extractSlider(noReasoningHtml), null);
});

test('ProvidersTab renders inline global ThinkingLevelSlider, adaptation/legacy notices, single-fixed read-only, and hides non-reasoning', () => {
  // 4-tier global default (unset thumb, active 默认 button, no disclosure wrapper).
  const defaultHtml = renderProvidersTab({ defaultModelRef: MODELS.fourTier.modelRef });
  assertSingleThinkingHeading(defaultHtml);
  assert.doesNotMatch(defaultHtml, /思考强度：/);
  assert.deepEqual(extractSlider(defaultHtml), {
    min: '0',
    max: '3',
    now: undefined,
    text: '默认',
    disabled: undefined,
  });
  assert.deepEqual(extractTickLevels(defaultHtml), ['off', 'low', 'medium', 'high']);
  assert.deepEqual(extractScaleLabels(defaultHtml), ['关闭', '低', '中', '高']);
  assert.deepEqual(extractAutoButton(defaultHtml), { pressed: 'true', text: '默认' });
  assert.doesNotMatch(defaultHtml, /class="tls-thumb"/);
  assertNoMinimalText(defaultHtml);

  // 6-tier explicit global level.
  const extendedHtml = renderProvidersTab({
    defaultModelRef: MODELS.extended.modelRef,
    globalThinkingLevel: 'xhigh',
  });
  assert.deepEqual(extractSlider(extendedHtml), {
    min: '0',
    max: '5',
    now: '4',
    text: '很高',
    disabled: undefined,
  });
  assert.deepEqual(extractTickLevels(extendedHtml), ['off', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(extractScaleLabels(extendedHtml), ['关闭', '最高']);
  assert.deepEqual(extractAutoButton(extendedHtml), { pressed: 'false', text: '默认' });
  assert.match(extendedHtml, /class="tls-thumb"/);
  assertNoMinimalText(extendedHtml);

  // 7-tier persistent global level (English locale check).
  const persistentEnHtml = renderProvidersTab({
    defaultModelRef: MODELS.persistent.modelRef,
    globalThinkingLevel: 'persistent',
    language: 'en',
  });
  assertSingleThinkingHeading(persistentEnHtml, 'Thinking level');
  assert.deepEqual(extractSlider(persistentEnHtml), {
    min: '0',
    max: '6',
    now: '6',
    text: 'Persistent',
    disabled: undefined,
  });
  assert.deepEqual(extractTickLevels(persistentEnHtml), ['off', 'low', 'medium', 'high', 'xhigh', 'max', 'persistent']);
  assert.deepEqual(extractScaleLabels(persistentEnHtml), ['Off', 'Persistent']);
  assert.deepEqual(extractAutoButton(persistentEnHtml), { pressed: 'false', text: 'Default' });
  assertNoMinimalText(persistentEnHtml);

  // 4-tier adapted preference.
  const adaptedHtml = renderProvidersTab({
    defaultModelRef: MODELS.fourTier.modelRef,
    globalThinkingLevel: 'max',
  });
  assert.deepEqual(extractSlider(adaptedHtml), {
    min: '0',
    max: '3',
    now: '3',
    text: '高',
    disabled: undefined,
  });
  assert.deepEqual(extractAutoButton(adaptedHtml), { pressed: 'false', text: '默认' });
  assert.match(adaptedHtml, /已保留「最高」偏好，当前模型使用「高」/);

  // Legacy minimal on model supporting minimal.
  const legacyHtml = renderProvidersTab({
    defaultModelRef: MODELS.withMinimal.modelRef,
    globalThinkingLevel: 'minimal',
  });
  assert.deepEqual(extractSlider(legacyHtml), {
    min: '0',
    max: '3',
    now: undefined,
    text: '旧设置',
    disabled: undefined,
  });
  assert.deepEqual(extractTickLevels(legacyHtml), ['off', 'low', 'medium', 'high']);
  assert.deepEqual(extractAutoButton(legacyHtml), { pressed: 'false', text: '默认' });
  assert.doesNotMatch(legacyHtml, /class="tls-thumb"/);
  assert.match(legacyHtml, /当前保留了旧版思考强度设置，重新选择档位即可更新/);
  assertNoMinimalText(legacyHtml);

  // minimal+1 stays interactive 1-stop slider.
  const minimalPlusOneHtml = renderProvidersTab({
    defaultModelRef: MODELS.minimalPlusOne.modelRef,
    globalThinkingLevel: 'minimal',
  });
  assert.deepEqual(extractSlider(minimalPlusOneHtml), {
    min: '0',
    max: '0',
    now: undefined,
    text: '旧设置',
    disabled: undefined,
  });
  assert.deepEqual(extractTickLevels(minimalPlusOneHtml), ['high']);
  assert.deepEqual(extractScaleLabels(minimalPlusOneHtml), ['高']);
  assertNoMinimalText(minimalPlusOneHtml);

  // Single-fixed read-only with dual notices and no slider.
  const fixedHtml = renderProvidersTab({
    defaultModelRef: MODELS.singleFixed.modelRef,
    globalThinkingLevel: 'xhigh',
  });
  assert.equal(extractSlider(fixedHtml), null);
  assert.match(fixedHtml, /role="status"[^>]*aria-label="思考强度"/);
  assertSingleThinkingHeading(fixedHtml);
  assert.match(fixedHtml, /class="tls-value">高<\/span>/);
  assert.match(fixedHtml, /class="tls-fixed-pill">固定<\/span>/);
  assert.match(fixedHtml, /当前模型仅支持「高」档位/);
  assert.match(fixedHtml, /已保留「很高」偏好，当前模型使用「高」/);

  // Non-reasoning hides slider completely.
  const noReasoningHtml = renderProvidersTab({ defaultModelRef: MODELS.noReasoning.modelRef });
  assert.doesNotMatch(noReasoningHtml, /思考强度/);
  assert.equal(extractSlider(noReasoningHtml), null);
});

test('Desktop BotModelPanel renders ThinkingLevelSlider without duplicate headers across tiers, saving, single-fixed, and non-reasoning', () => {
  // 4-tier following global.
  const followHtml = renderDesktopBotModelPanel(createBotState({
    botModelRef: MODELS.fourTier.modelRef,
    globalThinkingLevel: 'medium',
  }));
  assertSingleThinkingHeading(followHtml);
  assert.doesNotMatch(followHtml, /bot-studio-field-label/);
  assert.doesNotMatch(followHtml, /role="radiogroup"[^>]*aria-label="思考强度"/);
  assert.deepEqual(extractSlider(followHtml), {
    min: '0',
    max: '3',
    now: '2',
    text: '跟随全局 · 中',
    disabled: undefined,
  });
  assert.deepEqual(extractTickLevels(followHtml), ['off', 'low', 'medium', 'high']);
  assert.deepEqual(extractScaleLabels(followHtml), ['关闭', '低', '中', '高']);
  assert.deepEqual(extractAutoButton(followHtml), { pressed: 'true', text: '跟随全局' });
  assert.match(followHtml, /class="tls-root is-auto"/);
  assert.match(followHtml, /强度越高，响应越慢。/);
  assertNoMinimalText(followHtml);

  // 7-tier persistent custom override.
  const persistentHtml = renderDesktopBotModelPanel(createBotState({
    botModelRef: MODELS.persistent.modelRef,
    thinkingLevel: 'persistent',
  }));
  assert.deepEqual(extractSlider(persistentHtml), {
    min: '0',
    max: '6',
    now: '6',
    text: '持续',
    disabled: undefined,
  });
  assert.deepEqual(extractTickLevels(persistentHtml), ['off', 'low', 'medium', 'high', 'xhigh', 'max', 'persistent']);
  assert.deepEqual(extractScaleLabels(persistentHtml), ['关闭', '持续']);
  assert.deepEqual(extractAutoButton(persistentHtml), { pressed: 'false', text: '跟随全局' });
  assertNoMinimalText(persistentHtml);

  // Adapted + saving disables slider and displays saving indicator.
  const adaptedSavingHtml = renderDesktopBotModelPanel(createBotState({
    botModelRef: MODELS.fourTier.modelRef,
    thinkingLevel: 'max',
    saving: true,
  }));
  assert.deepEqual(extractSlider(adaptedSavingHtml), {
    min: '0',
    max: '3',
    now: '3',
    text: '高',
    disabled: 'true',
  });
  assert.match(adaptedSavingHtml, /class="tls-saving"[^>]*role="status"[^>]*>保存中…<\/span>/);
  assert.match(adaptedSavingHtml, /已保留「最高」偏好，当前模型使用「高」/);

  // minimal+1 with legacy minimal.
  const minimalPlusOneHtml = renderDesktopBotModelPanel(createBotState({
    botModelRef: MODELS.minimalPlusOne.modelRef,
    thinkingLevel: 'minimal',
  }));
  assert.deepEqual(extractSlider(minimalPlusOneHtml), {
    min: '0',
    max: '0',
    now: undefined,
    text: '旧设置',
    disabled: undefined,
  });
  assert.deepEqual(extractTickLevels(minimalPlusOneHtml), ['high']);
  assert.doesNotMatch(minimalPlusOneHtml, /class="tls-thumb"/);
  assertNoMinimalText(minimalPlusOneHtml);

  // Single-fixed read-only.
  const fixedHtml = renderDesktopBotModelPanel(createBotState({ botModelRef: MODELS.singleFixed.modelRef }));
  assert.equal(extractSlider(fixedHtml), null);
  assert.match(fixedHtml, /role="status"[^>]*aria-label="思考强度"/);
  assertSingleThinkingHeading(fixedHtml);
  assert.match(fixedHtml, /class="tls-fixed-pill">固定<\/span>/);
  assert.match(fixedHtml, /当前模型仅支持「高」档位/);

  // Non-reasoning hidden.
  const noReasoningHtml = renderDesktopBotModelPanel(createBotState({ botModelRef: MODELS.noReasoning.modelRef }));
  assert.doesNotMatch(noReasoningHtml, /思考强度/);
  assert.equal(extractSlider(noReasoningHtml), null);
});
