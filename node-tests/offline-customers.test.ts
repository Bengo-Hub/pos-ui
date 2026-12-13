// C13 item 8: offline customer dataset. Before, the customer picker and the credit hint were
// online-only: offline the cashier could neither find a customer nor see the credit limit, so a
// credit sale offline went unchecked. Run from pos-ui/: node --experimental-strip-types --test node-tests/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mergeCustomers, searchCachedCustomers, offlineCreditCheck, customerKey, MAX_CACHED_CUSTOMERS,
} from '../src/lib/offline/customers.ts';

const c = (id: string, name: string, phone: string, extra: Record<string, unknown> = {}) =>
  ({ id, customer_name: name, customer_phone: phone, ...extra });

test('search results are remembered, newest first, deduped by contact, phone or id', () => {
  let list = mergeCustomers([], [c('1', 'Ann Wanjiru', '0712000001'), c('', 'Ben', '0712000002', { crm_contact_id: 'crm-b' })]);
  list = mergeCustomers(list, [c('1', 'Ann W.', '0712000001')]);
  assert.equal(list.length, 2);
  assert.equal(list[0].customer_name, 'Ann W.');
  assert.equal(customerKey(list[1]), 'crm:crm-b');
  const many = Array.from({ length: MAX_CACHED_CUSTOMERS + 10 }, (_, i) => c(String(i), `C${i}`, `07${i}`));
  assert.equal(mergeCustomers([], many).length, MAX_CACHED_CUSTOMERS);
});

test('offline search matches phone digits, name words and email', () => {
  const list = [c('1', 'Ann Wanjiru', '+254 712 000001', { customer_email: 'ann@x.co' }), c('2', 'Ben Otieno', '0722000002')];
  assert.deepEqual(searchCachedCustomers(list, { phone: '0712000001' }).map((x) => x.id), ['1']);
  assert.deepEqual(searchCachedCustomers(list, { name: 'otie' }).map((x) => x.id), ['2']);
  assert.deepEqual(searchCachedCustomers(list, { email: 'ANN@' }).map((x) => x.id), ['1']);
  assert.deepEqual(searchCachedCustomers(list, {}), []);
});

test('an offline credit sale is checked against the cached limit and always flagged', () => {
  const credit = { credit_limit: '10000', outstanding_debit: '7000', cached_at: '2026-12-08T10:00:00Z' };
  const ok = offlineCreditCheck(credit, 2500);
  assert.equal(ok.allowed, true);
  assert.equal(ok.flagged, true);
  const over = offlineCreditCheck(credit, 3500);
  assert.equal(over.allowed, false);
  assert.match(over.reason, /limit/);
  const unknown = offlineCreditCheck(undefined, 100);
  assert.equal(unknown.allowed, false);
  assert.match(unknown.reason, /not been checked/);
  // No limit set means treasury allows any amount online; offline it is allowed but flagged.
  const noLimit = offlineCreditCheck({ outstanding_debit: '0', cached_at: 'x' }, 50000);
  assert.equal(noLimit.allowed, true);
  assert.equal(noLimit.flagged, true);
});
