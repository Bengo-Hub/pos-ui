// C13 offline hardening: queue rules (src/lib/sync/queue-rules.ts).
// Run from pos-ui/: node --experimental-strip-types --test node-tests/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  paymentIdempotencyKey, shouldPostBundledPayment, isPrunable, pendingIndexValue, SYNCED_RETENTION_MS,
  oversoldItems, linesMissingOnServer, shouldRequeueLandedReplay,
} from '../src/lib/sync/queue-rules.ts';

// Item 2: two split payments of the same amount on one offline order used to share one key, so the
// server replayed the first and the second payment never posted.
test('two equal split payments get different idempotency keys', () => {
  const a = { local_id: 'u-1', local_order_id: 'o-1', tender_method: 'cash', amount: 500 };
  const b = { local_id: 'u-2', local_order_id: 'o-1', tender_method: 'cash', amount: 500 };
  assert.notEqual(paymentIdempotencyKey(a), paymentIdempotencyKey(b));
  assert.equal(paymentIdempotencyKey(a), 'pay-u-1');
});

test('the old key formula reproduces the collision (regression guard)', () => {
  const legacyA = { local_order_id: 'o-1', tender_method: 'cash', amount: 500 };
  const legacyB = { local_order_id: 'o-1', tender_method: 'cash', amount: 500 };
  // Rows queued by older builds keep their old key so a replay of an already-landed payment dedups.
  assert.equal(paymentIdempotencyKey(legacyA), paymentIdempotencyKey(legacyB));
  assert.equal(paymentIdempotencyKey(legacyA), 'pay-o-1-cash-500');
});

// Item 5: an order queued with a bundled pending_payment AND a separately queued payment for the
// same order both posted.
test('a bundled payment is skipped when the order has its own queued payment', () => {
  const order = { local_id: 'o-1', pending_payment: { amount: 500 } };
  assert.equal(shouldPostBundledPayment(order, [{ local_order_id: 'o-1', dead_letter: false }]), false);
  assert.equal(shouldPostBundledPayment(order, [{ local_order_id: 'o-2' }]), true);
  assert.equal(shouldPostBundledPayment({ local_id: 'o-3' }, []), false);
});

// Item 6: synced rows were never pruned.
test('synced rows older than the retention window are prunable; pending and dead rows never', () => {
  const now = Date.parse('2026-12-09T12:00:00Z');
  const old = new Date(now - SYNCED_RETENTION_MS - 1000).toISOString();
  const recent = new Date(now - 1000).toISOString();
  assert.equal(isPrunable({ synced: true, synced_at: old, created_at: old }, now), true);
  assert.equal(isPrunable({ synced: true, synced_at: recent, created_at: old }, now), false);
  assert.equal(isPrunable({ synced: false, created_at: old }, now), false);
  assert.equal(isPrunable({ synced: false, dead_letter: true, created_at: old }, now), false);
  // Rows without synced_at fall back to created_at.
  assert.equal(isPrunable({ synced: true, created_at: old }, now), true);
});

// Item 10: after the queue drains, items sold below zero offline are reported, worst first.
test('oversold report lists only negative stock, worst first', () => {
  const items = [
    { sku: 'A', name: 'A', stock_quantity: 3 },
    { sku: 'B', name: 'B', stock_quantity: -1 },
    { sku: 'C', name: 'C' },
    { sku: 'D', name: 'D', stock_quantity: -5 },
  ];
  assert.deepEqual(oversoldItems(items).map((i) => i.sku), ['D', 'B']);
});

test('pending index value is 1 only for rows still waiting', () => {
  assert.equal(pendingIndexValue({ synced: false }), 1);
  assert.equal(pendingIndexValue({ synced: true }), 0);
  assert.equal(pendingIndexValue({ synced: false, dead_letter: true }), 0);
});

// sofain-limited, December 2026: a bill whose first send landed but whose answer was lost.
test('items added to a queued bill that the server order lacks are found by client_line_id', () => {
  const base = { sku: 'SODA' };
  const kept = { sku: 'BEER', metadata: { client_line_id: 'k1:0' } };
  const lost = { sku: 'FISH', metadata: { client_line_id: 'k2:0' } };
  const queued = [base, kept, lost];
  assert.deepEqual(linesMissingOnServer(queued, [{ metadata: null }, { metadata: { client_line_id: 'k1:0' } }]), [lost]);
  // An answer without lines: pos-api skips the ones it has, so send every stamped line.
  assert.deepEqual(linesMissingOnServer(queued, []), [kept, lost]);
  assert.deepEqual(linesMissingOnServer([base], []), []);
});

test('only a body-mismatch rejection is requeued, and only once', () => {
  const error = 'Idempotency-Key already used with a different request body';
  assert.equal(shouldRequeueLandedReplay({ synced: false, dead_letter: true, sync_error: error }), true);
  assert.equal(shouldRequeueLandedReplay({ synced: false, dead_letter: true, sync_error: error, landed_replay_retried: true }), false);
  assert.equal(shouldRequeueLandedReplay({ synced: false, dead_letter: true, sync_error: 'outlet_id is required' }), false);
  assert.equal(shouldRequeueLandedReplay({ synced: false, dead_letter: false, sync_error: error }), false);
  assert.equal(shouldRequeueLandedReplay({ synced: true, dead_letter: true, sync_error: error }), false);
});
