// Local customer receipt for a sale rung up offline (C13 item 9; src/lib/offline/receipt.ts).
// Run from pos-ui/: node --experimental-strip-types --test node-tests/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildOfflineReceipt } from '../src/lib/offline/receipt.ts';

const order = {
  local_id: 'abcdef12-3456-7890-abcd-ef1234567890',
  outlet_id: 'out-1',
  currency: 'KES',
  subtotal: 900,
  tax_total: 144,
  total_amount: 1000,
  discount_amount: 44,
  created_at: '2026-12-11T09:30:00.000Z',
  customer_name: 'Jane',
  rung_up_by_name: 'Cashier A',
  lines: [
    { sku: 'A1', name: 'Soap', quantity: 2, unit_price: 250, total_price: 500 },
    { sku: 'B2', name: 'Lotion', quantity: 1, unit_price: 500, total_price: 500 },
  ],
};

test('builds a provisional receipt from the queued order and its payments', () => {
  const r = buildOfflineReceipt(order, [
    { tender_method: 'cash', amount: 600, amount_tendered: 1000 },
    { tender_method: 'mpesa_manual', amount: 400 },
  ]);
  assert.equal(r.order_number, 'Offline ABCDEF');
  assert.equal(r.receipt_number, 'Offline ABCDEF');
  assert.equal(r.offline, true);
  assert.equal(r.lines.length, 2);
  assert.equal(r.total_amount, 1000);
  assert.equal(r.amount_paid, 1000);
  assert.equal(r.balance_due, 0);
  assert.equal(r.payment_method, 'cash + mpesa_manual');
  assert.equal(r.amount_tendered, 1000);
  assert.equal(r.change_due, 400);
  assert.equal(r.bill_to, 'Jane');
  assert.equal(r.served_by, 'Cashier A');
  assert.equal(r.barcode_png, undefined, 'no server barcode before sync');
});

test('a bundled payment counts and a credit sale leaves the balance owed', () => {
  const r = buildOfflineReceipt(
    { ...order, pending_payment: { tender_method: 'on_account', amount: 1000 } },
    [],
  );
  assert.equal(r.amount_paid, 0);
  assert.equal(r.balance_due, 1000);
  assert.equal(r.payment_method, 'on_account');
});
