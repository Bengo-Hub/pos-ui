import assert from 'node:assert/strict';
import { test } from 'node:test';

const { looseStock, sellableStock } = await import('../src/lib/pos/stock.ts');

test('a loose item sold from a pack counts what its sealed packs open into', () => {
  const eggs = { stock_quantity: 4, stock_with_packs: 64 };
  assert.equal(sellableStock(eggs), 64);
  assert.equal(looseStock(eggs), 4);
});

test('an item without packs uses its own stock and shows no loose figure', () => {
  assert.equal(sellableStock({ stock_quantity: 9 }), 9);
  assert.equal(looseStock({ stock_quantity: 9 }), undefined);
  assert.equal(sellableStock({}), undefined);
});

test('packs with nothing in them add no loose figure', () => {
  const empty = { stock_quantity: 3, stock_with_packs: 3 };
  assert.equal(sellableStock(empty), 3);
  assert.equal(looseStock(empty), undefined);
});

test('an oversold loose balance stays visible', () => {
  assert.equal(sellableStock({ stock_quantity: -2, stock_with_packs: 22 }), 22);
  assert.equal(looseStock({ stock_quantity: -2, stock_with_packs: 22 }), -2);
});
