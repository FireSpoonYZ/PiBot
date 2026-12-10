import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveCenterFileBatches, uniqueCenterFileIds } from '../src/center-files/resolveBatches.ts';

const ids = Array.from({ length: 65 }, (_, i) => `id-${i}`);

test('resolve batches deduplicate before splitting and merge responses in request order', async () => {
  const uniqueIds = uniqueCenterFileIds([ids[0], ...ids, ids[32]]);
  const expectedBatches = [ids.slice(0, 32), ids.slice(32, 64), ids.slice(64)];
  const first = { fileId: ids[0], status: 'not_found' };
  const last = { fileId: ids[64], status: 'not_found' };
  const replies = [
    { libraryId: '', items: [first] },
    { libraryId: 'first-library', items: null },
    { libraryId: 'other-library', items: [last] },
  ];
  let completed = 0;
  const result = await resolveCenterFileBatches(uniqueIds, async batch => {
    assert.deepEqual(batch, expectedBatches[completed]);
    await Promise.resolve();
    return replies[completed++];
  });
  assert.deepEqual(result, { libraryId: 'first-library', items: [first, last] });
});

test('resolve batches skip empty input and stop at the second batch rejection', async () => {
  assert.deepEqual(await resolveCenterFileBatches([], assert.fail), {
    libraryId: '',
    items: [],
  });
  const failure = new Error('second batch failed');
  const calls = [];
  const resolving = resolveCenterFileBatches(ids, async batch => {
    calls.push(batch);
    if (calls.length === 2) throw failure;
    return { libraryId: 'first-library', items: [] };
  });
  await assert.rejects(resolving, error => error === failure);
  assert.deepEqual(calls, [ids.slice(0, 32), ids.slice(32, 64)]);
});
