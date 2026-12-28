import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const vite = await createServer({
  root: ROOT,
  configFile: false,
  server: { middlewareMode: true, ws: false, watch: null },
  optimizeDeps: { noDiscovery: true },
  esbuild: { jsx: 'automatic' },
});
test.after(() => vite.close());

const { LanguageOverride } = await vite.ssrLoadModule('/web/src/ui.tsx');
const {
  GLOBAL_DEFAULT_THINKING_LEVEL,
  INHERIT_THINKING_LEVEL,
  resolveThinkingLevelState,
} = await vite.ssrLoadModule('/web/src/bot-settings/thinkingLevels.ts');
const {
  ThinkingLevelSlider,
  computeFillRatio,
  computeStopPercent,
  resolveCommitChoice,
  resolveKeyboardStopIndex,
  resolveSliderStopIndex,
} = await vite.ssrLoadModule('/web/src/bot-settings/ThinkingLevelSlider.tsx');

const zh = (z, _e) => z;
const en = (_z, e) => e;

const MODELS = {
  fourTier: {
    reasoning: true,
    supportedThinkingLevels: ['off', 'low', 'medium', 'high'],
  },
  fiveTier: {
    reasoning: true,
    supportedThinkingLevels: ['off', 'low', 'medium', 'high', 'xhigh'],
  },
  sixTier: {
    reasoning: true,
    supportedThinkingLevels: ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
  },
  persistentTier: {
    reasoning: true,
    supportedThinkingLevels: ['off', 'low', 'medium', 'high', 'xhigh', 'max', 'persistent'],
  },
  withMinimal: {
    reasoning: true,
    supportedThinkingLevels: ['off', 'minimal', 'low', 'medium', 'high'],
  },
  noMinimal: {
    reasoning: true,
    supportedThinkingLevels: ['off', 'low', 'high', 'max'],
  },
  minimalPlusOne: {
    reasoning: true,
    supportedThinkingLevels: ['minimal', 'high'],
  },
  singleFixed: {
    reasoning: true,
    supportedThinkingLevels: ['high'],
  },
  noReasoning: {
    reasoning: false,
    supportedThinkingLevels: ['off'],
  },
};

function renderSlider(props, language = 'zh') {
  return renderToStaticMarkup(
    createElement(
      LanguageOverride,
      { value: language },
      createElement(ThinkingLevelSlider, {
        onChange() {},
        ...props,
      }),
    ),
  );
}

function extractTickLevels(html) {
  return [...html.matchAll(/class="tls-tick[^"]*"[^>]*data-level="([^"]+)"/g)].map((m) => m[1]);
}

function extractScaleLabels(html) {
  return [...html.matchAll(/<button[^>]*class="tls-scale-btn[^"]*"[^>]*>([\s\S]*?)<\/button>/g)].map((m) =>
    m[1].replace(/<[^>]+>/g, '').trim(),
  );
}

function assertNoMinimalText(html) {
  assert.doesNotMatch(html, /\bminimal\b/i, 'Slider UI must never expose minimal');
  assert.doesNotMatch(html, /极低|极简/, 'Slider UI must never expose 极低/极简');
}

test('ThinkingLevelSlider renders dynamic 4-tier, 5-tier, 6-tier, and 7-tier persistent options with expected ARIA and scale layout', () => {
  const fourState = resolveThinkingLevelState({
    scope: 'bot',
    model: MODELS.fourTier,
    preference: 'high',
    globalPreference: 'low',
    t: zh,
  });
  assert.equal(fourState.effectiveLevel, 'high');
  const fourHtml = renderSlider({ scope: 'bot', state: fourState });
  assert.match(fourHtml, /role="slider"/);
  assert.match(fourHtml, /aria-valuemin="0"/);
  assert.match(fourHtml, /aria-valuemax="3"/);
  assert.match(fourHtml, /aria-valuenow="3"/);
  assert.match(fourHtml, /aria-valuetext="高"/);
  assert.match(fourHtml, /class="tls-auto-btn"[^>]*aria-pressed="false"[^>]*>跟随全局<\/button>/);
  assert.match(fourHtml, /class="tls-thumb"[^>]*style="left:100%"/);
  assert.doesNotMatch(fourHtml, /tls-thumb-track/);
  assert.doesNotMatch(fourHtml, /class="tls-root[^"]*is-auto/);
  assert.deepEqual(extractTickLevels(fourHtml), ['off', 'low', 'medium', 'high']);
  assert.match(fourHtml, /class="tls-scale is-full"/);
  assert.deepEqual(extractScaleLabels(fourHtml), ['关闭', '低', '中', '高']);
  assertNoMinimalText(fourHtml);

  const fiveState = resolveThinkingLevelState({
    scope: 'bot',
    model: MODELS.fiveTier,
    preference: 'medium',
    t: zh,
  });
  const fiveHtml = renderSlider({ scope: 'bot', state: fiveState });
  assert.match(fiveHtml, /class="tls-thumb"[^>]*style="left:50%"/);
  assert.match(fiveHtml, /class="tls-scale is-full is-five"/);
  assert.deepEqual(extractScaleLabels(fiveHtml), ['关闭', '低', '中', '高', '很高']);
  assertNoMinimalText(fiveHtml);

  const sixState = resolveThinkingLevelState({
    scope: 'bot',
    model: MODELS.sixTier,
    preference: 'xhigh',
    globalPreference: 'high',
    t: zh,
  });
  assert.equal(sixState.effectiveLevel, 'xhigh');
  const sixHtml = renderSlider({ scope: 'bot', state: sixState });
  assert.match(sixHtml, /aria-valuemax="5"/);
  assert.match(sixHtml, /aria-valuenow="4"/);
  assert.match(sixHtml, /aria-valuetext="很高"/);
  assert.deepEqual(extractTickLevels(sixHtml), ['off', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.match(sixHtml, /class="tls-scale is-edges"/);
  assert.deepEqual(extractScaleLabels(sixHtml), ['关闭', '最高']);
  assertNoMinimalText(sixHtml);

  const persistentState = resolveThinkingLevelState({
    scope: 'bot',
    model: MODELS.persistentTier,
    preference: 'persistent',
    t: en,
  });
  assert.equal(persistentState.effectiveLevel, 'persistent');
  const persistentHtml = renderSlider({ scope: 'bot', state: persistentState }, 'en');
  assert.match(persistentHtml, /Thinking level/);
  assert.match(persistentHtml, /aria-valuemax="6"/);
  assert.match(persistentHtml, /aria-valuenow="6"/);
  assert.match(persistentHtml, /aria-valuetext="Persistent"/);
  assert.match(persistentHtml, /Follow global/);
  assert.deepEqual(extractTickLevels(persistentHtml), ['off', 'low', 'medium', 'high', 'xhigh', 'max', 'persistent']);
  assert.match(persistentHtml, /class="tls-scale is-edges"/);
  assert.deepEqual(extractScaleLabels(persistentHtml), ['Off', 'Persistent']);
  assertNoMinimalText(persistentHtml);
});

test('ThinkingLevelSlider renders bot follow-global inherited state, global default vs explicit, saving hint, and disabled state', () => {
  // Bot following explicit global 'high': inherited resting thumb at index 3.
  const followHighState = resolveThinkingLevelState({
    scope: 'bot',
    model: MODELS.fourTier,
    preference: null,
    globalPreference: 'high',
    t: zh,
  });
  assert.equal(followHighState.effectiveLevel, 'high');
  const followHighHtml = renderSlider({
    scope: 'bot',
    state: followHighState,
    saving: true,
    hint: '强度越高，响应越慢。',
  });
  assert.match(followHighHtml, /class="tls-root is-auto"/);
  assert.match(followHighHtml, /class="tls-thumb"/);
  assert.match(followHighHtml, /aria-valuenow="3"/);
  assert.match(followHighHtml, /aria-valuetext="跟随全局 · 高"/);
  assert.match(followHighHtml, /class="tls-auto-btn is-active"[^>]*aria-pressed="true"[^>]*>跟随全局<\/button>/);
  assert.match(followHighHtml, /class="tls-saving"[^>]*role="status"[^>]*>保存中…<\/span>/);
  assert.match(followHighHtml, /class="tls-hint">强度越高，响应越慢。<\/p>/);

  // Bot following unset global default: no active thumb, aria-valuenow omitted.
  const followDefaultState = resolveThinkingLevelState({
    scope: 'bot',
    model: MODELS.fourTier,
    preference: null,
    globalPreference: null,
    t: zh,
  });
  assert.equal(followDefaultState.effectiveLevel, null);
  const followDefaultHtml = renderSlider({ scope: 'bot', state: followDefaultState });
  assert.match(followDefaultHtml, /class="tls-root is-auto is-unset"/);
  assert.doesNotMatch(followDefaultHtml, /class="tls-thumb"/);
  assert.doesNotMatch(followDefaultHtml, /aria-valuenow=/);
  assert.match(followDefaultHtml, /aria-valuetext="跟随全局 · 默认"/);
  assert.match(followDefaultHtml, /aria-pressed="true"/);

  // Global default vs explicit.
  const globalDefaultState = resolveThinkingLevelState({
    scope: 'global',
    model: MODELS.fourTier,
    preference: null,
    t: zh,
  });
  assert.equal(globalDefaultState.effectiveLevel, null);
  const globalDefaultHtml = renderSlider({ scope: 'global', state: globalDefaultState });
  assert.match(globalDefaultHtml, /class="tls-root is-auto is-unset"/);
  assert.doesNotMatch(globalDefaultHtml, /class="tls-thumb"/);
  assert.doesNotMatch(globalDefaultHtml, /aria-valuenow=/);
  assert.match(globalDefaultHtml, /aria-valuetext="默认"/);
  assert.match(globalDefaultHtml, /class="tls-auto-btn is-active"[^>]*aria-pressed="true"[^>]*>默认<\/button>/);

  const globalExplicitState = resolveThinkingLevelState({
    scope: 'global',
    model: MODELS.fourTier,
    preference: 'medium',
    t: zh,
  });
  assert.equal(globalExplicitState.effectiveLevel, 'medium');
  const globalExplicitHtml = renderSlider({
    scope: 'global',
    state: globalExplicitState,
    disabled: true,
  });
  assert.match(globalExplicitHtml, /class="tls-root is-disabled"/);
  assert.doesNotMatch(globalExplicitHtml, /class="tls-root[^"]*is-auto/);
  assert.match(globalExplicitHtml, /class="tls-thumb"/);
  assert.match(globalExplicitHtml, /aria-valuenow="2"/);
  assert.match(globalExplicitHtml, /aria-disabled="true"/);
  assert.match(globalExplicitHtml, /tabindex="-1"/);
  assert.match(globalExplicitHtml, /class="tls-auto-btn"[^>]*aria-pressed="false"/);
});

test('ThinkingLevelSlider handles readOnly single-fixed, non-reasoning hidden, adaptation notices, and legacy minimal without exposing minimal', () => {
  // Non-reasoning model returns null.
  const hiddenState = resolveThinkingLevelState({
    scope: 'bot',
    model: MODELS.noReasoning,
    preference: 'high',
    t: zh,
  });
  assert.equal(hiddenState.effectiveLevel, null);
  assert.equal(renderSlider({ scope: 'bot', state: hiddenState }), '');

  // Single-fixed read-only with both readOnlyNotice and adaptationNotice.
  const fixedAdaptedState = resolveThinkingLevelState({
    scope: 'global',
    model: MODELS.singleFixed,
    preference: 'max',
    t: zh,
  });
  assert.equal(fixedAdaptedState.effectiveLevel, 'high');
  const fixedHtml = renderSlider({ scope: 'global', state: fixedAdaptedState });
  assert.match(fixedHtml, /class="tls-root is-readonly"/);
  assert.match(fixedHtml, /role="status"[^>]*aria-label="思考强度"/);
  assert.doesNotMatch(fixedHtml, /role="slider"/);
  assert.match(fixedHtml, /class="tls-value">高<\/span>/);
  assert.match(fixedHtml, /class="tls-fixed-pill">固定<\/span>/);
  assert.match(fixedHtml, /当前模型仅支持「高」档位/);
  assert.match(fixedHtml, /已保留「最高」偏好，当前模型使用「高」/);
  assertNoMinimalText(fixedHtml);

  // Bot following adapted global preference renders adaptation notice over hint.
  const adaptedBotState = resolveThinkingLevelState({
    scope: 'bot',
    model: MODELS.fourTier,
    preference: null,
    globalPreference: 'max',
    t: zh,
  });
  assert.equal(adaptedBotState.effectiveLevel, 'high');
  const adaptedBotHtml = renderSlider({
    scope: 'bot',
    state: adaptedBotState,
    hint: 'SHOULD_NOT_SHOW_OVER_NOTICE',
  });
  assert.match(adaptedBotHtml, /role="status">全局已保留「最高」偏好，当前模型使用「高」<\/p>/);
  assert.doesNotMatch(adaptedBotHtml, /SHOULD_NOT_SHOW_OVER_NOTICE/);

  // Legacy minimal on model supporting minimal: unset thumb, legacy notice, zero minimal exposure.
  const legacyMinimalState = resolveThinkingLevelState({
    scope: 'global',
    model: MODELS.withMinimal,
    preference: 'minimal',
    t: zh,
  });
  assert.equal(legacyMinimalState.effectiveLevel, null);
  const legacyMinimalHtml = renderSlider({ scope: 'global', state: legacyMinimalState });
  assert.doesNotMatch(legacyMinimalHtml, /class="tls-thumb"/);
  assert.doesNotMatch(legacyMinimalHtml, /aria-valuenow=/);
  assert.match(legacyMinimalHtml, /class="tls-value">旧设置<\/span>/);
  assert.match(legacyMinimalHtml, /当前保留了旧版思考强度设置，重新选择档位即可更新/);
  assertNoMinimalText(legacyMinimalHtml);

  // Legacy minimal on minimal+1 single-visible-stop model: interactive 1-stop slider centered at 50%.
  const singleStopState = resolveThinkingLevelState({
    scope: 'bot',
    model: MODELS.minimalPlusOne,
    preference: 'minimal',
    t: zh,
  });
  assert.equal(singleStopState.readOnly, false);
  assert.equal(singleStopState.effectiveLevel, null);
  const singleStopHtml = renderSlider({ scope: 'bot', state: singleStopState });
  assert.match(singleStopHtml, /role="slider"/);
  assert.match(singleStopHtml, /aria-valuemin="0"/);
  assert.match(singleStopHtml, /aria-valuemax="0"/);
  assert.doesNotMatch(singleStopHtml, /aria-valuenow=/);
  assert.match(singleStopHtml, /data-level="high"[^>]*style="left:50%"/);
  assert.match(singleStopHtml, /class="tls-scale is-single"/);
  assert.deepEqual(extractScaleLabels(singleStopHtml), ['高']);
  assertNoMinimalText(singleStopHtml);

  // Legacy minimal clamped to visible 'low' on model without minimal.
  const clampedMinimalState = resolveThinkingLevelState({
    scope: 'bot',
    model: MODELS.noMinimal,
    preference: 'minimal',
    t: zh,
  });
  assert.equal(clampedMinimalState.effectiveLevel, 'low');
  const clampedMinimalHtml = renderSlider({ scope: 'bot', state: clampedMinimalState });
  assert.match(clampedMinimalHtml, /aria-valuenow="1"/);
  assert.match(clampedMinimalHtml, /class="tls-thumb"/);
  assert.match(clampedMinimalHtml, /已保留旧版偏好，当前模型使用「低」/);
  assertNoMinimalText(clampedMinimalHtml);
});

test('ThinkingLevelSlider compact mode shows edge labels only (and single label for 1-stop) while hiding header saving text', () => {
  const fourState = resolveThinkingLevelState({
    scope: 'bot',
    model: MODELS.fourTier,
    preference: 'medium',
    t: zh,
  });
  const compactHtml = renderSlider({
    scope: 'bot',
    state: fourState,
    compact: true,
    saving: true,
  });
  assert.match(compactHtml, /class="tls-root is-compact"/);
  assert.doesNotMatch(compactHtml, /class="tls-saving"/);
  assert.deepEqual(extractTickLevels(compactHtml), ['off', 'low', 'medium', 'high']);
  assert.match(compactHtml, /class="tls-scale is-edges"/);
  assert.deepEqual(extractScaleLabels(compactHtml), ['关闭', '高']);

  const singleStopState = resolveThinkingLevelState({
    scope: 'bot',
    model: MODELS.minimalPlusOne,
    preference: 'high',
    t: zh,
  });
  const compactSingleHtml = renderSlider({
    scope: 'bot',
    state: singleStopState,
    compact: true,
  });
  assert.match(compactSingleHtml, /class="tls-scale is-single"/);
  assert.deepEqual(extractScaleLabels(compactSingleHtml), ['高']);
});

test('slider snapping, geometry, keyboard navigation, and commit deduplication helpers handle all edge cases', () => {
  // Pointer snapping across 4 stops (0..3) on a 300px track starting at x=100.
  assert.equal(resolveSliderStopIndex(50, 100, 300, 4), 0);
  assert.equal(resolveSliderStopIndex(100, 100, 300, 4), 0);
  assert.equal(resolveSliderStopIndex(149, 100, 300, 4), 0);
  assert.equal(resolveSliderStopIndex(151, 100, 300, 4), 1);
  assert.equal(resolveSliderStopIndex(200, 100, 300, 4), 1);
  assert.equal(resolveSliderStopIndex(300, 100, 300, 4), 2);
  assert.equal(resolveSliderStopIndex(390, 100, 300, 4), 3);
  assert.equal(resolveSliderStopIndex(500, 100, 300, 4), 3);

  // Single-stop & invalid rect guards.
  assert.equal(resolveSliderStopIndex(250, 100, 300, 1), 0);
  assert.equal(resolveSliderStopIndex(250, 100, 0, 4), 0);
  assert.equal(resolveSliderStopIndex(Number.NaN, 100, 300, 4), 0);

  // Stop percentage & fill ratio geometry.
  assert.equal(computeStopPercent(0, 1), 50);
  assert.equal(computeFillRatio(0, 1), 0);
  assert.equal(computeFillRatio(-1, 4), 0);
  assert.equal(computeStopPercent(0, 4), 0);
  assert.equal(computeStopPercent(3, 4), 100);
  assert.equal(computeFillRatio(2, 5), 0.5);

  // Keyboard navigation.
  assert.equal(resolveKeyboardStopIndex('ArrowRight', 1, 4), 2);
  assert.equal(resolveKeyboardStopIndex('ArrowUp', 3, 4), 3);
  assert.equal(resolveKeyboardStopIndex('ArrowLeft', 2, 4), 1);
  assert.equal(resolveKeyboardStopIndex('ArrowDown', 0, 4), 0);
  assert.equal(resolveKeyboardStopIndex('Home', 3, 4), 0);
  assert.equal(resolveKeyboardStopIndex('End', 0, 4), 3);
  assert.equal(resolveKeyboardStopIndex('ArrowRight', -1, 4), 0);
  assert.equal(resolveKeyboardStopIndex('ArrowLeft', -1, 4), 0);
  assert.equal(resolveKeyboardStopIndex('End', -1, 4), 3);
  assert.equal(resolveKeyboardStopIndex('Escape', 1, 4), null);
  assert.equal(resolveKeyboardStopIndex('Tab', 1, 4), null);

  // Commit deduplication & pinning inherited/adapted levels.
  const fourOptions = [
    { value: 'off', label: '关闭' },
    { value: 'low', label: '低' },
    { value: 'medium', label: '中' },
    { value: 'high', label: '高' },
  ];
  // Following global 'high' (__inherit): dragging/clicking 'high' MUST commit 'high' to pin override.
  assert.equal(resolveCommitChoice(fourOptions, 3, INHERIT_THINKING_LEVEL), 'high');
  // Already stored 'high': releasing on 'high' deduplicates -> null.
  assert.equal(resolveCommitChoice(fourOptions, 3, 'high'), null);
  // Clamped preference or legacy minimal (storedChoiceValue === undefined): clicking 'high' commits 'high'.
  assert.equal(resolveCommitChoice(fourOptions, 3, undefined), 'high');
  // Global default (''): clicking 'low' commits 'low'.
  assert.equal(resolveCommitChoice(fourOptions, 1, GLOBAL_DEFAULT_THINKING_LEVEL), 'low');
  // Out-of-range index: null.
  assert.equal(resolveCommitChoice(fourOptions, -1, INHERIT_THINKING_LEVEL), null);
  assert.equal(resolveCommitChoice(fourOptions, 4, INHERIT_THINKING_LEVEL), null);
});

test('thinking-level-slider.css respects cross-platform WebView baseline and touch ergonomics', () => {
  const css = fs.readFileSync(path.join(ROOT, 'web/src/bot-settings/thinking-level-slider.css'), 'utf8');
  assert.match(css, /touch-action:\s*pan-y/);
  assert.match(css, /\.tls-track-hit\s*\{[^}]*min-height:\s*var\(--tap-min/s);
  assert.match(css, /@media\s*\(pointer:\s*coarse\)\s*\{\s*\.tls-auto-btn\s*\{[^}]*min-height:\s*var\(--tap-min/s);
  assert.match(css, /@media\s*\(hover:\s*hover\)\s*and\s*\(pointer:\s*fine\)/);
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  assert.doesNotMatch(css, /color-mix\(/i);
  assert.doesNotMatch(css, /@starting-style/i);
  assert.doesNotMatch(css, /anchor-name|position-anchor/i);
  assert.doesNotMatch(css, /@container/i);
  assert.doesNotMatch(css, /light-dark\(/i);
  assert.doesNotMatch(css, /transition\s*:\s*all\b/i);
  assert.doesNotMatch(css, /tls-thumb-track/);
  assert.doesNotMatch(css, /(?<![A-Za-z0-9_-])(?:#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})(?![A-Za-z0-9_-])|(?:rgba?|hsla?)\s*\()/i);
});
