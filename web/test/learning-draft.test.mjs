import assert from 'node:assert/strict';
import test from 'node:test';
import {
  editLearningDraft, invalidLearningField, learningPatch, learningValues, rebaseAfterToggle,
} from '../src/learning/learningDraft.ts';

const settings = {
  revision: 4,
  review: { enabled: true, memoryEvery: 10, skillEvery: 10 },
  curator: { intervalHours: 168, minIdleHours: 2, staleAfterDays: 14, archiveAfterDays: 30, consolidate: false },
  reviewModelRef: 'provider/review',
  curatorModelRef: null,
  budget: { maxIterations: 16, maxInputTokens: null, callTimeoutMs: 900000, jobTimeoutMs: 1800000, pollTimeoutMs: 20000 },
};

test('local toggle advances the baseline without saving or losing pending edits', () => {
  const draft = editLearningDraft(settings, null, { memoryEvery: '27' });
  const saved = { ...settings, revision: 5, review: { ...settings.review, enabled: false } };
  const next = rebaseAfterToggle(draft, 4, saved);
  assert.deepEqual(next.base, saved);
  assert.equal(next.values.memoryEvery, '27');
  assert.equal(next.values.skillEvery, '10');
  assert.deepEqual(learningPatch(next), { review: { memoryEvery: 27 } });
  assert.equal(editLearningDraft(saved, next, { memoryEvery: '10' }), null);
});

test('10000 remains an ordinary valid numeric interval without special-case coercion', () => {
  const withHighInterval = { ...settings, review: { ...settings.review, skillEvery: 10000 } };
  assert.equal(learningValues(withHighInterval).skillEvery, '10000');
  assert.equal(invalidLearningField(learningValues(withHighInterval)), null);
  const draft = editLearningDraft(settings, null, { skillEvery: '10000' });
  assert.deepEqual(learningPatch(draft), { review: { skillEvery: 10000 } });
});

test('background changes and mismatched toggle receipts cannot replace the original revision', () => {
  const draft = editLearningDraft(settings, null, { skillEvery: '27' });
  const external = { ...settings, revision: 5, review: { ...settings.review, skillEvery: 27 } };
  const next = editLearningDraft(external, draft, { consolidate: true });
  assert.deepEqual(next.base, settings);
  assert.deepEqual(learningPatch(next), { review: { skillEvery: 27 }, curator: { consolidate: true } });
  const saved = { ...external, revision: 6 };
  assert.equal(rebaseAfterToggle(next, 4, saved), next);
  assert.equal(rebaseAfterToggle(next, 5, saved), next);
});

test('invalid raw input stays editable and blocks the entire patch', () => {
  for (const [field, value] of [
    ['memoryEvery', ''], ['minIdleHours', ' '], ['minIdleHours', '-0.5'], ['skillEvery', '1.5'],
    ['memoryEvery', '10001'], ['intervalHours', '0'], ['archiveAfterDays', '100001'],
    ['staleAfterDays', 'NaN'], ['minIdleHours', 'Infinity'], ['curatorModelRef', 'missing-provider'],
    ['reviewModelRef', 'p/' + 'x'.repeat(511)],
  ]) {
    const draft = editLearningDraft(settings, null, { consolidate: true, [field]: value });
    assert.equal(draft.values[field], value);
    assert.equal(invalidLearningField(draft.values), field);
    assert.equal(learningPatch(draft), null);
  }
});

test('fractional idle hours, trimmed models and explicit clears produce only effective changes', () => {
  const draft = editLearningDraft(settings, null, {
    memoryEvery: '10.0', minIdleHours: '0.25', reviewModelRef: ' ', curatorModelRef: ' p/model ',
  });
  assert.deepEqual(learningPatch(draft), {
    curator: { minIdleHours: 0.25 }, reviewModelRef: null, curatorModelRef: 'p/model',
  });
  const values = learningValues(settings);
  assert.equal(editLearningDraft(settings, null, values), null);
  assert.equal(learningPatch({ base: settings, values: { ...values, reviewModelRef: ' provider/review ' } }), null);
});
