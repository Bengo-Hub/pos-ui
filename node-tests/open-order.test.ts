// One cart makes one order. alpha-china-market had 22 unpaid copies of sales by December 2026: each
// time a payment was closed or failed the till forgot the order it had made and created another.
//
// Run from pos-ui/: node --experimental-strip-types --test node-tests/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  balanceDue,
  nextStepForOpenOrder,
  saleSignature,
  shortfall,
  type OpenOrder,
} from '../src/lib/pos/open-order.ts';

const cart = {
  outletId: 'outlet-1',
  orderSubtype: 'retail',
  discountAmount: 200,
  lines: [{ sku: 'STANLEY-FLORAL', quantity: 1, unit_price: 2000, total_price: 2000 }],
};
const open: OpenOrder = {
  orderId: 'o-1', orderNumber: '001719', clientReference: 'attempt-1', signature: saleSignature(cart),
};
const unpaid = { status: 'draft', total: 1800, paid: 0 };

test('no earlier order: create one', () => {
  assert.deepEqual(nextStepForOpenOrder(null, saleSignature(cart), null), { action: 'create' });
});

test('payment closed or failed, same cart: charge the same order again', () => {
  assert.deepEqual(nextStepForOpenOrder(open, saleSignature(cart), unpaid), { action: 'reuse' });
});

test('the order cannot be read (weak network): still the same order', () => {
  assert.deepEqual(nextStepForOpenOrder(open, saleSignature(cart), null), { action: 'reuse' });
});

test('cart changed: the new order replaces the unpaid one', () => {
  const changed = saleSignature({ ...cart, discountAmount: 0 });
  assert.deepEqual(nextStepForOpenOrder(open, changed, unpaid), { action: 'replace' });
  assert.deepEqual(nextStepForOpenOrder(open, changed, null), { action: 'replace' });
});

test('the customer approved the payment after the window was closed: never charge again', () => {
  for (const status of ['completed', 'paid', 'closed']) {
    const paid = { status, total: 1800, paid: 1800 };
    assert.deepEqual(nextStepForOpenOrder(open, saleSignature(cart), paid), { action: 'already_paid', sameCart: true });
    assert.deepEqual(
      nextStepForOpenOrder(open, saleSignature({ ...cart, discountAmount: 0 }), paid),
      { action: 'already_paid', sameCart: false },
    );
  }
});

test('part paid: collect the balance on that order, whatever the cart says now', () => {
  const part = { status: 'draft', total: 1800, paid: 1600 };
  assert.deepEqual(nextStepForOpenOrder(open, saleSignature(cart), part), { action: 'collect_balance', due: 200 });
  assert.deepEqual(
    nextStepForOpenOrder(open, saleSignature({ ...cart, discountAmount: 0 }), part),
    { action: 'collect_balance', due: 200 },
  );
});

test('the order was voided, cancelled, refunded or deleted elsewhere: start a new one', () => {
  for (const status of ['voided', 'cancelled', 'refunded', 'deleted']) {
    assert.deepEqual(
      nextStepForOpenOrder(open, saleSignature(cart), { status, total: 1800, paid: 0 }),
      { action: 'create' },
      status,
    );
  }
});

test('the signature survives a reload and ignores approvals and keys', () => {
  const sale = { ...cart, promotionId: undefined };
  assert.equal(saleSignature(JSON.parse(JSON.stringify(sale))), saleSignature(sale));
  assert.equal(
    saleSignature({ ...cart, clientReference: 'x', replacesClientReference: 'y', approvalToken: 't', approvalCode: 'c', ageVerified: true }),
    saleSignature(cart),
  );
  assert.notEqual(saleSignature({ ...cart, customerPhone: '0700000000' }), saleSignature(cart));
});

test('shortfall: what a payment left unpaid', () => {
  assert.equal(shortfall({ is_cash: true, order_status: 'draft', outstanding: 200 }), 200);
  assert.equal(shortfall({ is_cash: true, order_status: 'completed', outstanding: 0 }), 0);
  assert.equal(shortfall({ is_cash: true, order_status: 'draft', outstanding: 0.005 }), 0);
  // An online payment is confirmed later, so the order still owes everything at this point.
  assert.equal(shortfall({ is_cash: false, order_status: 'draft', outstanding: 1800 }), 0);
  // A pos-api that does not send the balance yet.
  assert.equal(shortfall({ is_cash: true }), 0);
});

test('balanceDue: total less what is paid', () => {
  assert.equal(balanceDue({ total_amount: 1800, paid_total: 1600 }), 200);
  assert.equal(balanceDue({ total_amount: 1800 }), 1800);
  assert.equal(balanceDue({ total_amount: 1800, paid_total: 1900 }), 0);
  assert.equal(balanceDue({ total_amount: 100.1, paid_total: 33.4 }), 66.7);
});
