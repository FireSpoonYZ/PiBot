import assert from 'node:assert/strict';
import test from 'node:test';
import { pendingCompositionParts } from '../src/center-files/bodyParts.ts';

const text = value => [{ type: 'text', text: value }];

test('only changed external text can replace an IME commit, not a re-render of the last input', () => {
  const confirmed = text('你好');
  assert.equal(pendingCompositionParts([...text('你'), ...text('好')], confirmed, null), null);
  // Explicit external replacement, clear and undo during the same composition are not mere echoes.
  const replacement = text('other');
  assert.equal(pendingCompositionParts(replacement, confirmed, null), replacement);
  assert.equal(pendingCompositionParts(text('other'), confirmed, replacement), replacement);
  assert.deepEqual(pendingCompositionParts([], confirmed, replacement), []);
  assert.equal(pendingCompositionParts(confirmed, confirmed, replacement), confirmed);
});
