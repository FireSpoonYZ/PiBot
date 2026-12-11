import test from 'node:test';
import assert from 'node:assert/strict';
import { applyBotModelOverridePatch } from '../../center-contract/model-selection.js';

test('applyBotModelOverridePatch edits only known fields and preserves untouched stored values', () => {
  const current = Object.freeze({
    modelRef: null, thinkingLevel: 'high', codemode: true, codemodeOnly: null, extra: 'keep',
  });
  assert.deepEqual(applyBotModelOverridePatch(current, { modelRef: 'provider/new' }), { ...current, modelRef: 'provider/new' });
  const next = applyBotModelOverridePatch(current, {
    modelRef: undefined, thinkingLevel: null, codemode: false, codemodeOnly: false, extra: 'ignore', unknown: true,
  });
  assert.deepEqual(next, { modelRef: null, codemode: false, codemodeOnly: false, extra: 'keep' });
});

test('model labels use refreshed observations without changing the editable override or revision', async () => {
  const { currentBotModelRefs } = await import('../src/center-admin/botModelDisplay.ts');
  for (const override of [undefined, null, 'C']) {
    const initial = override === undefined ? 'A' : override;
    const config = Object.freeze({ revision: 7, overrides: Object.freeze(override === undefined ? {} : { modelRef: override }),
      effective: { modelRef: initial }, global: { modelRef: 'A' } });
    assert.deepEqual(currentBotModelRefs(config), { effective: initial, global: 'A' });
    for (const latest of ['B', null]) {
      assert.deepEqual(currentBotModelRefs(config, undefined, latest), {
        effective: override === undefined ? latest : override, global: latest,
      });
    }
    const bot = { resolvedModel: { source: 'center_default', effectiveModelRef: 'B' } };
    assert.deepEqual(currentBotModelRefs(config, bot, 'A'), { effective: 'A', global: 'A' });
    assert.deepEqual(currentBotModelRefs(config, bot), { effective: 'B', global: 'B' });
  }
});
