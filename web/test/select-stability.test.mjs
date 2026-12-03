import assert from 'node:assert/strict';
import test from 'node:test';

import {
  EMPTY_ACTIVE_TARGET,
  resolveActiveIndex,
} from '../src/components/ui/selectState.ts';

function makeDeviceOptions() {
  return [
    { value: 'all', label: '所有设备' },
    { value: 'dev-1', label: 'Workstation' },
    { value: 'dev-2', label: 'Laptop' },
    { value: 'dev-3', label: 'Tablet · 离线' },
    { value: 'dev-4', label: 'Phone · 离线' },
  ];
}

test('Select open initialization picks selected enabled option, else first enabled, else -1', () => {
  const options = [
    { value: 'a', label: 'A', disabled: true },
    { value: 'b', label: 'B' },
    { value: 'c', label: 'C' },
  ];

  assert.equal(resolveActiveIndex(options, 2, EMPTY_ACTIVE_TARGET), 2);
  assert.equal(resolveActiveIndex(options, 0, EMPTY_ACTIVE_TARGET), 1);
  assert.equal(resolveActiveIndex(options, -1, EMPTY_ACTIVE_TARGET), 1);
  assert.equal(resolveActiveIndex([], -1, EMPTY_ACTIVE_TARGET), -1);
  assert.equal(
    resolveActiveIndex(
      [
        { value: 'a', label: 'A', disabled: true },
        { value: 'b', label: 'B', disabled: true },
      ],
      0,
      EMPTY_ACTIVE_TARGET,
    ),
    -1,
  );
});

test('Select preserves active option across rebuilt identical options and label refreshes', () => {
  const firstOptions = makeDeviceOptions();
  const hoveredTarget = { value: 'dev-4', index: 4 };

  // Rebuilt options array (new array & item object references) must not reset active highlight to selectedIndex (0).
  const rebuiltOptions = makeDeviceOptions();
  assert.notEqual(rebuiltOptions, firstOptions);
  assert.notEqual(rebuiltOptions[4], firstOptions[4]);
  assert.equal(resolveActiveIndex(rebuiltOptions, 0, hoveredTarget), 4);

  // Label updates on other options still preserve the active option.
  const relabeledOptions = makeDeviceOptions().map(opt =>
    opt.value === 'dev-2' ? { ...opt, label: 'Laptop · 离线' } : opt,
  );
  assert.equal(resolveActiveIndex(relabeledOptions, 0, hoveredTarget), 4);
});

test('Select reconciles active option cleanly across insertions, deletions, reorders, and disabling', () => {
  const base = makeDeviceOptions();
  const activeDev3 = { value: 'dev-3', index: 3 };

  // Insertion before active item shifts index while tracking the same option value.
  const inserted = [base[0], { value: 'dev-0', label: 'New Host' }, ...base.slice(1)];
  assert.equal(resolveActiveIndex(inserted, 0, activeDev3), 4);
  assert.equal(inserted[4].value, 'dev-3');

  // Deletion before active item shifts index backward while tracking the same option value.
  const deletedBefore = [base[0], base[2], base[3], base[4]];
  assert.equal(resolveActiveIndex(deletedBefore, 0, activeDev3), 2);
  assert.equal(deletedBefore[2].value, 'dev-3');

  // Reordering tracks the active option to its new index.
  const reordered = [base[0], base[4], base[3], base[2], base[1]];
  assert.equal(resolveActiveIndex(reordered, 0, activeDev3), 2);
  assert.equal(reordered[2].value, 'dev-3');

  // Removing the active item falls back to a valid enabled option (next forward, else previous backward).
  const removedMid = [base[0], base[1], base[2], base[4]];
  const nextAfterMid = resolveActiveIndex(removedMid, 0, activeDev3);
  assert.equal(nextAfterMid, 3);
  assert.equal(removedMid[nextAfterMid].value, 'dev-4');

  const removedEnd = base.slice(0, 4);
  const nextAfterEnd = resolveActiveIndex(removedEnd, 0, { value: 'dev-4', index: 4 });
  assert.equal(nextAfterEnd, 3);
  assert.equal(removedEnd[nextAfterEnd].value, 'dev-3');

  // Disabling the active item moves off it to the nearest enabled option (or -1 if none remain).
  const disabledActive = base.map(opt => (opt.value === 'dev-3' ? { ...opt, disabled: true } : opt));
  const movedForward = resolveActiveIndex(disabledActive, 0, activeDev3);
  assert.equal(movedForward, 4);
  assert.equal(Boolean(disabledActive[movedForward].disabled), false);

  const disabledTail = base.map(opt =>
    opt.value === 'dev-3' || opt.value === 'dev-4' ? { ...opt, disabled: true } : opt,
  );
  const movedBackward = resolveActiveIndex(disabledTail, 0, activeDev3);
  assert.equal(movedBackward, 2);
  assert.equal(Boolean(disabledTail[movedBackward].disabled), false);

  assert.equal(
    resolveActiveIndex(
      base.map(opt => ({ ...opt, disabled: true })),
      0,
      activeDev3,
    ),
    -1,
  );

  // Opening empty then receiving enabled options initializes to selected enabled item.
  assert.equal(resolveActiveIndex([], -1, EMPTY_ACTIVE_TARGET), -1);
  assert.equal(resolveActiveIndex(base, 2, EMPTY_ACTIVE_TARGET), 2);
});
