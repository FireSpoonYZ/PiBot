import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openCenterStore } from '../../center-server/data/index.js';
import { createHandlers } from '../../center-server/operations/center-admin.js';
import { applyBotModelOverridePatch } from '../../center-contract/model-selection.js';
import { parseRuntimeConfig, describeModelCatalog } from '../../host-core/runtime-models.js';
import {
  GLOBAL_DEFAULT_THINKING_LEVEL,
  INHERIT_THINKING_LEVEL,
  resolveThinkingLevelState,
} from '../src/bot-settings/thinkingLevels.ts';

const centerPiModels = await import(
  new URL('../../center-server/node_modules/@earendil-works/pi-ai/dist/models.js', import.meta.url)
);
const hostPiModels = await import(
  new URL('../../host-core/node_modules/@earendil-works/pi-ai/dist/models.js', import.meta.url)
);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const zh = (z, _e) => z;
const en = (_z, e) => e;
const BOT_ACTOR = { kind: 'bot', deviceId: 'dev-1', botId: 'bot-1' };
const ALL_SDK_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const VISIBLE_LEVELS = ['off', 'low', 'medium', 'high', 'xhigh', 'max'];
const ZH_LABELS = { off: '关闭', low: '低', medium: '中', high: '高', xhigh: '很高', max: '最高' };

const MODEL_FIXTURES = [
  { id: 'plain-chat', name: 'Plain Chat', reasoning: false, thinkingLevelMap: { high: 'secret-wire-high', max: 'secret-wire-max' } },
  { id: 'default-reasoning', name: 'Default Reasoning', reasoning: true },
  { id: 'xhigh-max-model', name: 'XHigh Max', reasoning: true, thinkingLevelMap: { xhigh: 'provider-xhigh', max: 'provider-max' } },
  { id: 'sparse-deepseek', name: 'Sparse DeepSeek', reasoning: true, thinkingLevelMap: { minimal: null, low: 'low', medium: null, high: 'high', max: 'max' } },
  { id: 'antigravity-no-off', name: 'Antigravity No Off', reasoning: true, thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: null } },
  { id: 'single-fixed', name: 'Single Fixed', reasoning: true, thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, high: 'high' } },
  { id: 'off-clamps-minimal', name: 'No Off With Minimal', reasoning: true, thinkingLevelMap: { off: null, minimal: 'minimal', low: 'low', medium: 'medium', high: 'high' } },
];

function assertNoMinimalMention(state) {
  const strings = [
    state.fixedLabel,
    state.effectiveLabel,
    state.summaryLabel,
    state.adaptationNotice,
    state.readOnlyNotice,
    state.notice,
    state.followGlobal?.label,
    state.followGlobal?.valueLabel,
    state.followGlobal?.detailLabel,
    ...state.options.map((o) => o.label),
    ...state.options.map((o) => o.value),
  ].filter((v) => typeof v === 'string');
  for (const text of strings) {
    assert.doesNotMatch(text, /minimal|极低|极简/i, `UI text must never mention minimal: ${text}`);
  }
}

test('Center getModelPicker and center_get_model_picker expose SDK supportedThinkingLevels without leaking model config', async () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-thinking-picker-'));
  const store = openCenterStore({ dataRoot, encryptionKey: new Uint8Array(32).fill(42) });
  try {
    store.putCredential('acme-key', { expectedRevision: null, value: 'sk-super-secret' });
    store.putProvider({
      id: 'acme',
      name: 'Acme',
      api: 'openai-completions',
      baseUrl: 'https://internal.acme.example/v1',
      credentialRef: 'acme-key',
      enabled: true,
      configured: true,
      custom: { headers: { 'X-Secret': 'provider-secret' } },
    }, null);

    for (const fixture of MODEL_FIXTURES) {
      store.putModel('acme', {
        id: fixture.id,
        name: fixture.name,
        api: 'openai-completions',
        baseUrl: 'https://secret-model.acme.example/v1',
        headers: { 'X-Model-Header': 'model-secret-value' },
        contextWindow: 128000,
        maxTokens: 8192,
        input: ['text'],
        reasoning: fixture.reasoning,
        ...(fixture.thinkingLevelMap ? { thinkingLevelMap: fixture.thinkingLevelMap } : {}),
        compat: { thinkingFormat: 'secret-compat' },
        cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
        samplingParams: { temperature: 0.7 },
        enabled: true,
      }, null);
    }

    const picker = store.getModelPicker();
    const byRef = new Map(picker.models.map((item) => [item.modelRef, item]));
    for (const fixture of MODEL_FIXTURES) {
      const item = byRef.get(`acme/${fixture.id}`);
      assert.ok(item, `missing picker item for ${fixture.id}`);
      assert.deepEqual(item.supportedThinkingLevels, centerPiModels.getSupportedThinkingLevels(fixture));
    }

    const rawJson = JSON.stringify(picker);
    for (const forbidden of [
      'thinkingLevelMap',
      'provider-xhigh',
      'provider-max',
      'secret-wire-high',
      'model-secret-value',
      'provider-secret',
      'secret-model.acme.example',
      'secret-compat',
      'sk-super-secret',
    ]) {
      assert.equal(rawJson.includes(forbidden), false, `picker leaked config token: ${forbidden}`);
    }

    // Center-admin sanitization strips invalid thinking levels and extra model config fields.
    const handlers = createHandlers({
      owner: async (method, route) => {
        assert.equal(method, 'GET');
        assert.equal(route, '/api/model-picker');
        return {
          ...picker,
          models: picker.models.map((m) => ({
            ...m,
            thinkingLevelMap: { max: 'leaked' },
            supportedThinkingLevels: [...m.supportedThinkingLevels, 'bogus', 123],
          })),
          sync: { source: 'pi', syncedAt: null, error: null },
        };
      },
    });
    const sanitized = await handlers.center_get_model_picker({}, BOT_ACTOR);
    const sanitizedByRef = new Map(sanitized.models.map((item) => [item.modelRef, item]));
    for (const fixture of MODEL_FIXTURES) {
      const item = sanitizedByRef.get(`acme/${fixture.id}`);
      assert.deepEqual(item.supportedThinkingLevels, centerPiModels.getSupportedThinkingLevels(fixture));
      assert.equal('thinkingLevelMap' in item, false);
    }

    // Legacy picker payload without supportedThinkingLevels stays compatible.
    const legacyHandlers = createHandlers({
      owner: async () => ({
        defaultModel: 'acme/default-reasoning',
        models: [{ modelRef: 'acme/default-reasoning', name: 'Default Reasoning', contextWindow: 128000, maxTokens: 8192, reasoning: true }],
        starredModels: [],
        sync: { source: 'pi', syncedAt: null, error: null },
      }),
    });
    const legacyPicker = await legacyHandlers.center_get_model_picker({}, BOT_ACTOR);
    assert.equal('supportedThinkingLevels' in legacyPicker.models[0], false);
  } finally {
    store.close();
    fs.rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('host-core describeModelCatalog exposes SDK supportedThinkingLevels without leaking thinkingLevelMap', () => {
  const { models, defaultModel } = parseRuntimeConfig({
    defaultModel: 'local/sparse-deepseek',
    providers: [{
      id: 'local',
      name: 'Local',
      baseUrl: 'http://127.0.0.1:11434/v1',
      api: 'openai-completions',
      models: MODEL_FIXTURES.map((f) => ({
        id: f.id,
        name: f.name,
        contextWindow: 65536,
        maxTokens: 4096,
        reasoning: f.reasoning,
        ...(f.thinkingLevelMap ? { thinkingLevelMap: f.thinkingLevelMap } : {}),
      })),
    }],
  });

  const catalog = describeModelCatalog(models, defaultModel);
  const byRef = new Map(catalog.models.map((m) => [m.modelRef, m]));
  for (const fixture of MODEL_FIXTURES) {
    const entry = byRef.get(`local/${fixture.id}`);
    assert.ok(entry);
    assert.deepEqual(entry.supportedThinkingLevels, hostPiModels.getSupportedThinkingLevels(fixture));
  }
  assert.equal(JSON.stringify(catalog).includes('thinkingLevelMap'), false);
  assert.equal(JSON.stringify(catalog).includes('provider-xhigh'), false);
});

test('resolveThinkingLevelState matches pinned Pi SDK capability & clampThinkingLevel matrix without exposing minimal', () => {
  const extraFixtures = [
    { id: 'minimal-only', reasoning: true, thinkingLevelMap: { off: null, minimal: 'minimal', low: null, medium: null, high: null } },
    { id: 'off-minimal', reasoning: true, thinkingLevelMap: { off: 'off', minimal: 'minimal', low: null, medium: null, high: null } },
    { id: 'minimal-high', reasoning: true, thinkingLevelMap: { off: null, minimal: 'minimal', low: null, medium: null, high: 'high' } },
  ];

  for (const fixture of [...MODEL_FIXTURES, ...extraFixtures]) {
    const centerSupported = centerPiModels.getSupportedThinkingLevels(fixture);
    const hostSupported = hostPiModels.getSupportedThinkingLevels(fixture);
    assert.deepEqual(centerSupported, hostSupported);

    const visibleExpected = centerSupported.filter((level) => level !== 'minimal');
    const shouldBeVisible = fixture.reasoning !== false
      && centerSupported.some((level) => level !== 'off')
      && visibleExpected.length > 0;

    for (const level of ALL_SDK_LEVELS) {
      const expectedCenter = centerPiModels.clampThinkingLevel(fixture, level);
      const expectedHost = hostPiModels.clampThinkingLevel(fixture, level);
      assert.equal(expectedCenter, expectedHost);

      const state = resolveThinkingLevelState({
        scope: 'bot',
        model: { reasoning: fixture.reasoning, supportedThinkingLevels: centerSupported },
        preference: level,
        globalPreference: null,
        t: zh,
      });
      assertNoMinimalMention(state);
      assert.equal(state.visible, shouldBeVisible, `visibility mismatch for ${fixture.id}`);

      if (!shouldBeVisible) {
        assert.deepEqual(state.options, []);
        assert.equal(state.effectiveLabel, null);
        assert.equal(state.activeChoiceValue, undefined);
        assert.equal(state.storedChoiceValue, undefined);
        continue;
      }

      assert.deepEqual(state.options.map((o) => o.value), visibleExpected);
      if (expectedCenter === 'minimal') {
        assert.equal(state.effectiveLabel, null, `must not fake visible label when clamped to minimal (${fixture.id}/${level})`);
        assert.equal(state.activeChoiceValue, undefined);
        assert.equal(state.storedChoiceValue, undefined);
        assert.equal(state.summaryLabel, level === 'minimal' ? '旧设置' : '自动适配');
        assert.ok(state.adaptationNotice);
      } else {
        assert.equal(state.effectiveLabel, ZH_LABELS[expectedCenter], `effectiveLabel mismatch (${fixture.id}/${level})`);
        assert.equal(state.summaryLabel, ZH_LABELS[expectedCenter]);
        assert.equal(state.activeChoiceValue, expectedCenter);
        // When clamped or legacy minimal, storedChoiceValue stays undefined so clicking activeChoiceValue saves an explicit override.
        assert.equal(state.storedChoiceValue, level === expectedCenter ? level : undefined);
        assert.equal(Boolean(state.adaptationNotice), expectedCenter !== level || level === 'minimal');
      }
    }
  }
});

test('resolveThinkingLevelState: follow-global, single-fixed vs minimal+1, global scope, and legacy Center fallback', () => {
  const stdModel = { reasoning: true, supportedThinkingLevels: ['off', 'minimal', 'low', 'medium', 'high'] };
  const noMinimal = { reasoning: true, supportedThinkingLevels: ['off', 'low', 'high', 'max'] };
  const fixedModel = { reasoning: true, supportedThinkingLevels: ['high'] };

  // Null/undefined/off-only reasoning models hide thinking UI.
  for (const hiddenModel of [null, undefined, { reasoning: true, supportedThinkingLevels: ['off'] }]) {
    const hidden = resolveThinkingLevelState({ scope: 'bot', model: hiddenModel, preference: 'high', globalPreference: 'max', t: zh });
    assert.equal(hidden.visible, false);
    assert.equal(hidden.readOnly, false);
    assert.equal(hidden.notice, null);
  }

  // Bot following an adapted global preference, plus English copy check.
  const followAdapted = resolveThinkingLevelState({ scope: 'bot', model: stdModel, preference: undefined, globalPreference: 'max', t: zh });
  assert.equal(followAdapted.isFollowingGlobal, true);
  assert.equal(followAdapted.storedChoiceValue, INHERIT_THINKING_LEVEL);
  assert.equal(followAdapted.activeChoiceValue, INHERIT_THINKING_LEVEL);
  assert.equal(followAdapted.effectiveLabel, '高');
  assert.equal(followAdapted.followGlobal.valueLabel, '高');
  assert.equal(followAdapted.followGlobal.detailLabel, '全局「最高」→ 当前「高」');
  assert.equal(followAdapted.adaptationNotice, '全局已保留「最高」偏好，当前模型使用「高」');
  assertNoMinimalMention(followAdapted);

  const followAdaptedEn = resolveThinkingLevelState({ scope: 'bot', model: stdModel, preference: 'max', globalPreference: null, t: en });
  assert.equal(followAdaptedEn.summaryLabel, 'High');
  assert.equal(followAdaptedEn.adaptationNotice, 'Kept "Max" preference; current model uses "High".');

  // Bot with own valid override still previews adapted global value in followGlobal.
  const overrideWithAdaptedGlobal = resolveThinkingLevelState({ scope: 'bot', model: stdModel, preference: 'low', globalPreference: 'max', t: zh });
  assert.equal(overrideWithAdaptedGlobal.isFollowingGlobal, false);
  assert.equal(overrideWithAdaptedGlobal.notice, null);
  assert.equal(overrideWithAdaptedGlobal.storedChoiceValue, 'low');
  assert.equal(overrideWithAdaptedGlobal.followGlobal.valueLabel, '高');
  assert.equal(overrideWithAdaptedGlobal.followGlobal.detailLabel, '全局「最高」→ 当前「高」');

  // Bot following global legacy minimal: never misreports when minimal is supported, adapts when absent.
  for (const t of [zh, en]) {
    const followGlobalMinimal = resolveThinkingLevelState({ scope: 'bot', model: stdModel, preference: null, globalPreference: 'minimal', t });
    assert.equal(followGlobalMinimal.isFollowingGlobal, true);
    assert.equal(followGlobalMinimal.effectiveLabel, null);
    assert.equal(followGlobalMinimal.storedChoiceValue, INHERIT_THINKING_LEVEL);
    assert.equal(followGlobalMinimal.activeChoiceValue, INHERIT_THINKING_LEVEL);
    assert.equal(followGlobalMinimal.followGlobal.valueLabel, t('旧设置', 'Legacy'));
    assert.ok(followGlobalMinimal.adaptationNotice);
    assertNoMinimalMention(followGlobalMinimal);
  }
  const followGlobalMinimalClamped = resolveThinkingLevelState({ scope: 'bot', model: noMinimal, preference: null, globalPreference: 'minimal', t: zh });
  assert.equal(followGlobalMinimalClamped.effectiveLabel, '低');
  assert.equal(followGlobalMinimalClamped.followGlobal.valueLabel, '低');
  assert.equal(followGlobalMinimalClamped.followGlobal.detailLabel, '旧版全局偏好 → 当前「低」');
  assert.equal(followGlobalMinimalClamped.adaptationNotice, '全局已保留旧版偏好，当前模型使用「低」');
  assertNoMinimalMention(followGlobalMinimalClamped);

  // Single-fixed model is readOnly; minimal + 1 visible level is NOT readOnly so legacy preferences stay replaceable.
  const fixedUnset = resolveThinkingLevelState({ scope: 'bot', model: fixedModel, preference: null, globalPreference: null, t: zh });
  assert.equal(fixedUnset.readOnly, true);
  assert.equal(fixedUnset.fixedLabel, '高');
  assert.equal(fixedUnset.effectiveLabel, '高');
  assert.equal(fixedUnset.adaptationNotice, null);
  assert.equal(fixedUnset.readOnlyNotice, '当前模型仅支持「高」档位');
  assert.equal(fixedUnset.notice, fixedUnset.readOnlyNotice);

  const fixedAdapted = resolveThinkingLevelState({ scope: 'bot', model: fixedModel, preference: 'max', globalPreference: null, t: zh });
  assert.equal(fixedAdapted.readOnly, true);
  assert.equal(fixedAdapted.readOnlyNotice, '当前模型仅支持「高」档位');
  assert.equal(fixedAdapted.adaptationNotice, '已保留「最高」偏好，当前模型使用「高」');
  assert.equal(fixedAdapted.notice, fixedAdapted.adaptationNotice);

  for (const levels of [['off', 'minimal'], ['minimal', 'high']]) {
    const replaceable = resolveThinkingLevelState({ scope: 'global', model: { reasoning: true, supportedThinkingLevels: levels }, preference: 'minimal', t: zh });
    assert.equal(replaceable.visible, true);
    assert.equal(replaceable.readOnly, false);
    assert.equal(replaceable.fixedLabel, null);
    assert.equal(replaceable.summaryLabel, '旧设置');
    assert.equal(replaceable.activeChoiceValue, undefined);
    assert.equal(replaceable.storedChoiceValue, undefined);
    assertNoMinimalMention(replaceable);
  }

  // Center global scope: default option, invalid preference fallback, explicit override on adaptation.
  for (const unset of [null, '', 'ultra']) {
    const globalDefault = resolveThinkingLevelState({ scope: 'global', model: stdModel, preference: unset, t: zh });
    assert.deepEqual(globalDefault.defaultOption, { value: GLOBAL_DEFAULT_THINKING_LEVEL, label: '默认' });
    assert.equal(globalDefault.storedChoiceValue, GLOBAL_DEFAULT_THINKING_LEVEL);
    assert.equal(globalDefault.activeChoiceValue, GLOBAL_DEFAULT_THINKING_LEVEL);
    assert.equal(globalDefault.summaryLabel, '默认');
    assert.equal(globalDefault.notice, null);
  }

  const globalAdapted = resolveThinkingLevelState({ scope: 'global', model: stdModel, preference: 'max', t: zh });
  assert.equal(globalAdapted.storedChoiceValue, undefined);
  assert.equal(globalAdapted.activeChoiceValue, 'high');
  assert.equal(globalAdapted.adaptationNotice, '已保留「最高」偏好，当前模型使用「高」');

  // Legacy Center without supportedThinkingLevels preserves xhigh/max without false clamping and never fakes legacy minimal.
  const legacyMax = resolveThinkingLevelState({ scope: 'global', model: { reasoning: true }, preference: '  xhigh  ', t: en });
  assert.deepEqual(legacyMax.options.map((o) => o.value), VISIBLE_LEVELS);
  assert.equal(legacyMax.summaryLabel, 'X-High');
  assert.equal(legacyMax.storedChoiceValue, 'xhigh');
  assert.equal(legacyMax.activeChoiceValue, 'xhigh');
  assert.equal(legacyMax.notice, null);

  const legacyMinimal = resolveThinkingLevelState({ scope: 'bot', model: { reasoning: true }, preference: 'minimal', globalPreference: null, t: zh });
  assert.equal(legacyMinimal.effectiveLabel, null);
  assert.equal(legacyMinimal.summaryLabel, '旧设置');
  assert.equal(legacyMinimal.activeChoiceValue, undefined);
  assert.equal(legacyMinimal.storedChoiceValue, undefined);
  assertNoMinimalMention(legacyMinimal);

  // Unsorted / duplicate / unknown levels from external payloads are deduplicated in SDK order without minimal.
  const normalized = resolveThinkingLevelState({
    scope: 'bot',
    model: { reasoning: true, supportedThinkingLevels: ['max', 'xhigh', 'low', 'minimal', 'low', 'unknown'] },
    preference: 'xhigh',
    globalPreference: null,
    t: zh,
  });
  assert.deepEqual(normalized.options.map((o) => o.value), ['low', 'xhigh', 'max']);
  assert.equal(normalized.effectiveLabel, '很高');
});

test('switching models preserves stored thinkingLevel preferences including xhigh/max and legacy minimal', () => {
  for (const preserved of ['max', 'xhigh', 'minimal']) {
    const base = Object.freeze({ modelRef: 'acme/xhigh-max-model', thinkingLevel: preserved, codemode: true });
    const switched = applyBotModelOverridePatch(base, { modelRef: 'acme/default-reasoning' });
    assert.deepEqual(switched, { modelRef: 'acme/default-reasoning', thinkingLevel: preserved, codemode: true });
    const inherited = applyBotModelOverridePatch(switched, { modelRef: null });
    assert.deepEqual(inherited, { thinkingLevel: preserved, codemode: true });
  }

  const hookSrc = fs.readFileSync(path.join(ROOT, 'web/src/bot-settings/useBotModelConfig.ts'), 'utf8');
  assert.match(hookSrc, /selectModelRef:\s*value\s*=>\s*commit\(\{\s*modelRef:\s*value\s*\?\?\s*null\s*\}\)/);
});
