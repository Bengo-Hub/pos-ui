// Modifier choices sent to pos-api (src/lib/pos/modifiers.ts).
// Run from pos-ui/: node --experimental-strip-types --test node-tests/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { modifiersTotal, selectedModifierDetails } from '../src/lib/pos/modifiers.ts';

const groups = [
  { id: 'size', name: 'Size', options: [{ id: 'm', name: 'Medium', price: 0 }, { id: 'l', name: 'Large', price: 150, sku: 'LRG' }] },
  { id: 'milk', name: 'Milk', options: [{ id: 'oat', name: 'Oat', price: 60 }] },
];

test('chosen options carry their name, price and sku in menu order', () => {
  const details = selectedModifierDetails(groups as never, { milk: ['oat'], size: ['l'] });
  assert.deepEqual(details.map((d) => [d.group_name, d.option_name, d.price_adjustment, d.sku]), [
    ['Size', 'Large', 150, 'LRG'],
    ['Milk', 'Oat', 60, undefined],
  ]);
  assert.equal(modifiersTotal(details), 210);
});

test('nothing chosen, no groups or an option that left the menu give nothing', () => {
  assert.deepEqual(selectedModifierDetails(groups as never, {}), []);
  assert.deepEqual(selectedModifierDetails(undefined, { size: ['l'] }), []);
  assert.deepEqual(selectedModifierDetails(groups as never, { size: ['xl'] }), []);
  assert.equal(modifiersTotal([]), 0);
});
