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

function createBotState({
  globalModelRef = MODELS.fourTier.modelRef,
  botModelRef,
  thinkingLevel,
  globalThinkingLevel,
} = {}) {
  const overrides = {};
  if (botModelRef !== undefined) overrides.modelRef = botModelRef;
  if (thinkingLevel !== undefined) overrides.thinkingLevel = thinkingLevel;
  const globalSelection = { modelRef: globalModelRef };
  if (globalThinkingLevel !== undefined) globalSelection.thinkingLevel = globalThinkingLevel;

  return {
    loading: false,
    busy: false,
    saving: false,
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

function extractThinkingRadios(html) {
  const group = html.match(/<div class="bs-chips ui-chips" role="radiogroup" aria-label="思考强度">([\s\S]*?)<\/div>/)?.[1] ?? '';
  const radios = [];
  for (const match of group.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)) {
    const checked = match[1].match(/aria-checked="(true|false)"/);
    if (!checked) continue;
    const text = match[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    radios.push({ active: checked[1] === 'true', text });
  }
  return radios;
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

function assertNoMinimalText(html) {
  assert.doesNotMatch(html, /\bminimal\b/i, 'UI must never expose minimal');
  assert.doesNotMatch(html, /极低|极简/, 'UI must never expose 极低/极简');
}

test('ModelSettingsPage renders dynamic supported levels, hides minimal/non-reasoning, and distinguishes single-fixed from minimal+1', () => {
  const extendedHtml = renderModelSettings(createBotState({
    botModelRef: MODELS.extended.modelRef,
    thinkingLevel: 'xhigh',
    globalThinkingLevel: 'high',
  }));
  const extendedRadios = extractThinkingRadios(extendedHtml);
  assert.deepEqual(
    extendedRadios.map((r) => r.text),
    ['跟随全局 高', '关闭', '低', '中', '高', '很高', '最高'],
  );
  assert.deepEqual(extendedRadios.filter((r) => r.active).map((r) => r.text), ['很高']);
  assertNoMinimalText(extendedHtml);

  const adaptedHtml = renderModelSettings(createBotState({
    botModelRef: MODELS.fourTier.modelRef,
    thinkingLevel: 'max',
  }));
  const adaptedRadios = extractThinkingRadios(adaptedHtml);
  assert.deepEqual(adaptedRadios.map((r) => r.text), ['跟随全局 默认', '关闭', '低', '中', '高']);
  assert.deepEqual(adaptedRadios.filter((r) => r.active).map((r) => r.text), ['高']);
  assert.match(adaptedHtml, /已保留「最高」偏好，当前模型使用「高」/);

  const minimalPlusOneHtml = renderModelSettings(createBotState({
    botModelRef: MODELS.minimalPlusOne.modelRef,
    thinkingLevel: 'minimal',
  }));
  const minimalPlusOneRadios = extractThinkingRadios(minimalPlusOneHtml);
  assert.deepEqual(minimalPlusOneRadios.map((r) => r.text), ['跟随全局 默认', '高']);
  assert.deepEqual(minimalPlusOneRadios.filter((r) => r.active), []);
  assert.match(minimalPlusOneHtml, /旧设置/);
  assertNoMinimalText(minimalPlusOneHtml);

  const fixedHtml = renderModelSettings(createBotState({ botModelRef: MODELS.singleFixed.modelRef }));
  assert.doesNotMatch(fixedHtml, /role="radiogroup"/);
  assert.match(fixedHtml, /固定/);
  assert.match(fixedHtml, /当前模型仅支持「高」档位/);

  const noReasoningHtml = renderModelSettings(createBotState({ botModelRef: MODELS.noReasoning.modelRef }));
  assert.doesNotMatch(noReasoningHtml, /思考强度/);
});

test('ProvidersTab renders global thinking summary, adaptation/legacy notices, single-fixed read-only, and hides non-reasoning', () => {
  const defaultHtml = renderProvidersTab({ defaultModelRef: MODELS.fourTier.modelRef });
  assert.match(defaultHtml, /思考强度：默认/);
  assertNoMinimalText(defaultHtml);

  const adaptedHtml = renderProvidersTab({
    defaultModelRef: MODELS.fourTier.modelRef,
    globalThinkingLevel: 'max',
  });
  assert.match(adaptedHtml, /思考强度：高/);
  assert.match(adaptedHtml, /已保留「最高」偏好，当前模型使用「高」/);

  const legacyHtml = renderProvidersTab({
    defaultModelRef: MODELS.withMinimal.modelRef,
    globalThinkingLevel: 'minimal',
  });
  assert.match(legacyHtml, /思考强度：旧设置/);
  assert.match(legacyHtml, /当前保留了旧版思考强度设置，重新选择档位即可更新/);
  assertNoMinimalText(legacyHtml);

  const fixedHtml = renderProvidersTab({
    defaultModelRef: MODELS.singleFixed.modelRef,
    globalThinkingLevel: 'xhigh',
  });
  assert.match(fixedHtml, /role="status"[^>]*aria-label="思考强度"/);
  assert.match(fixedHtml, /思考强度：高/);
  assert.match(fixedHtml, /固定/);
  assert.match(fixedHtml, /当前模型仅支持「高」档位/);
  assert.match(fixedHtml, /已保留「很高」偏好，当前模型使用「高」/);

  const noReasoningHtml = renderProvidersTab({ defaultModelRef: MODELS.noReasoning.modelRef });
  assert.doesNotMatch(noReasoningHtml, /思考强度/);
});
