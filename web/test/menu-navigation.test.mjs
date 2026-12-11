import assert from 'node:assert/strict';
import test from 'node:test';
import { menuIndexForKey } from '../src/components/ui/menuNavigation.ts';

test('menuIndexForKey wraps among enabled items and leaves non-navigation keys alone', () => {
  const disabled = { disabled: true };
  const items = [disabled, {}, disabled, {}, disabled];
  assert.equal(menuIndexForKey(items, 'Home'), 1);
  assert.equal(menuIndexForKey(items, 'End'), 3);
  assert.equal(menuIndexForKey(items, 'ArrowDown', 1), 3);
  assert.equal(menuIndexForKey(items, 'ArrowDown', 3), 1);
  assert.equal(menuIndexForKey(items, 'ArrowUp', 3), 1);
  assert.equal(menuIndexForKey(items, 'ArrowUp', 1), 3);
  assert.equal(menuIndexForKey([disabled], 'End'), -1);
  assert.equal(menuIndexForKey([], 'ArrowDown'), -1);
  assert.equal(menuIndexForKey(items, 'Tab'), undefined);
});
