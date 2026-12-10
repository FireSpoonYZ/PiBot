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
