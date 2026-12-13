// Interchangeable items at the till (C37; src/lib/pos/interchangeable.ts).
// Run from pos-ui/: node --experimental-strip-types --test node-tests/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shouldOfferAlternatives, pickAlternative, swapLine } from '../src/lib/pos/interchangeable.ts';

test('alternatives are offered only when the cart outruns known stock', () => {
  assert.equal(shouldOfferAlternatives(undefined, 5), false, 'stock unknown: never');
  assert.equal(shouldOfferAlternatives(3, 3), false);
  assert.equal(shouldOfferAlternatives(3, 4), true);
  assert.equal(shouldOfferAlternatives(0, 1), true);
});

test('the first alternative in stock and on the menu is picked', () => {
  const menu = new Set(['b', 'c']);
  const alts = [
    { item_id: 'a', name: 'A', available: 9 }, // not sold at this till
    { item_id: 'b', name: 'B', available: 0 },
    { item_id: 'c', name: 'C', available: 2 },
  ];
  assert.equal(pickAlternative(alts, (id) => menu.has(id))?.item_id, 'c');
  assert.equal(pickAlternative([], () => true), undefined);
});

test('a swap moves the units onto the alternative and records what was asked for', () => {
  const cart = [
    { id: 'x', name: 'Oil A', sku: 'A', price: 300, quantity: 3 },
    { id: 'y', name: 'Bread', sku: 'BR', price: 60, quantity: 1 },
  ];
  const alt = { id: 'z', name: 'Oil B', sku: 'B', price: 310 };
  const out = swapLine(cart, 'x', alt, 1);
  assert.equal(out.find((l) => l.id === 'x')?.quantity, 2);
  const swapped = out.find((l) => l.id === 'z');
  assert.equal(swapped?.quantity, 1);
  assert.deepEqual(swapped?.substitutedFor, { item_id: 'x', name: 'Oil A' });

  const all = swapLine(cart, 'x', alt, 3);
  assert.equal(all.some((l) => l.id === 'x'), false, 'a fully swapped line goes away');
  assert.equal(all.find((l) => l.id === 'z')?.quantity, 3);
  assert.equal(swapLine(cart, 'missing', alt, 1), cart, 'unknown line: unchanged');
});
