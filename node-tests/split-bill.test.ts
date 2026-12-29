// Splitting a bill by item. Run from pos-ui/: node --experimental-strip-types --test node-tests/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestTotals } from '../src/lib/pos/split-bill.ts';

const lines = [{ totalPrice: 600 }, { totalPrice: 300 }, { totalPrice: 100 }];

test('no discount: each guest pays their own lines', () => {
  assert.deepEqual([...guestTotals(lines, [1, 2, 2], 1000)], [[1, 600], [2, 400]]);
});

test('a bill discount is shared, and the guests together pay the bill', () => {
  assert.deepEqual([...guestTotals(lines, [1, 2, 2], 900)], [[1, 540], [2, 360]]);
});

test('uneven shares never fall short of the bill', () => {
  const totals = guestTotals([{ totalPrice: 100 }, { totalPrice: 100 }, { totalPrice: 100 }], [1, 2, 3], 100);
  assert.deepEqual([...totals.values()], [33.34, 33.34, 33.34]);
});

test('charges on top of the lines are not hidden in the shares', () => {
  assert.deepEqual([...guestTotals(lines, [1, 2, 2], 1100)], [[1, 600], [2, 400]]);
});

test('unassigned lines count for nobody', () => {
  assert.deepEqual([...guestTotals(lines, [1, 0, 0], 1000)], [[1, 600], [0, 400]]);
});
