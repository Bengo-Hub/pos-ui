// Payment state of the pickup / delivery queue (src/lib/api/online-order-state.ts), above all for a
// paid online order whose items were changed afterwards.
// Run from pos-ui/: node --experimental-strip-types --test node-tests/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { activeQuantity, amountDue, isOrderPaid, openBalance } from '../src/lib/api/online-order-state.ts';

const online = (metadata: Record<string, unknown>) => ({
  id: 'o1', order_number: 'ONL-1', status: 'open', total_amount: 1450, created_at: '2026-12-27T10:00:00Z',
  metadata: { online_order_id: 'x', online_grand_total: 1450, ...metadata },
});

test('a paid order swapped for dearer items is not paid until the balance is in', () => {
  const order = online({ prepaid: true, payment_status: 'paid', amount_due: 450 });
  assert.equal(openBalance(order), 450);
  assert.equal(isOrderPaid(order), false);
  assert.equal(amountDue(order), 450, 'only the balance is collected, never the whole total again');

  const settled = online({ prepaid: true, payment_status: 'paid', amount_due: 0 });
  assert.equal(openBalance(settled), 0);
  assert.equal(isOrderPaid(settled), true);
});

test('the rider collected the balance of a delivered order, so closing it asks nothing', () => {
  const order = online({ prepaid: true, amount_due: 450, dispatch_status: 'delivered' });
  assert.equal(openBalance(order), 0);
  assert.equal(isOrderPaid(order), true);
});

test('an unpaid order has a total to collect, not a balance', () => {
  const order = online({ prepaid: false, payment_status: 'pending', amount_due: 1450 });
  assert.equal(openBalance(order), 0);
  assert.equal(isOrderPaid(order), false);
  assert.equal(amountDue(order), 1450);
});

test('a till order is paid by its till payments', () => {
  const till = { ...online({}), metadata: {}, paid_total: 1000 };
  assert.equal(isOrderPaid(till), false);
  assert.equal(isOrderPaid({ ...till, paid_total: 1450 }), true);
  assert.equal(openBalance(till), 0);
});

test('units taken off a line are not packed', () => {
  assert.equal(activeQuantity({ id: 'l', name: 'Latte', quantity: 3, voided_qty: 1 }), 2);
  assert.equal(activeQuantity({ id: 'l', name: 'Latte', quantity: 3 }), 3);
});
