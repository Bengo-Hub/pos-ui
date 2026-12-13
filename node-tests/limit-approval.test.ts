// Cashier limits (C32): which retried request carries an approved ladder request
// (src/lib/approvals/limit-approval.ts).
// Run from pos-ui/: node --experimental-strip-types --test node-tests/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  actionMatchesRequest, parseLimitApproval, createApprovalStore, LIMIT_ACTION_LABELS,
} from '../src/lib/approvals/limit-approval.ts';

test('each gated action matches only its own write', () => {
  assert.ok(actionMatchesRequest('discount', 'post', '/api/v1/t/pos/orders'));
  assert.ok(!actionMatchesRequest('discount', 'get', '/api/v1/t/pos/orders'));
  assert.ok(actionMatchesRequest('void', 'post', '/api/v1/t/pos/orders/abc/void'));
  assert.ok(actionMatchesRequest('return', 'post', '/api/v1/t/pos/returns'));
  assert.ok(actionMatchesRequest('credit_sale', 'post', '/api/v1/t/pos/orders/abc/payments/intent'));
  assert.ok(actionMatchesRequest('drawer_open', 'post', '/api/v1/t/pos/drawers/d1/movements'));
  assert.ok(!actionMatchesRequest('void', 'post', '/api/v1/t/pos/orders'));
  assert.ok(!actionMatchesRequest('unknown', 'post', '/api/v1/t/pos/orders'));
  assert.equal(LIMIT_ACTION_LABELS.credit_sale, 'Credit sale');
});

test('parses the 422 a gated action returns, and ignores other errors', () => {
  const info = parseLimitApproval({
    error: 'approval required: void above 1000', approval_required: true, limit_approval: true,
    action: 'void', amount: 1500, percent: 0, levels: ['branch_manager'], approvals_per_level: 1, critical: false,
    outlet_id: 'o1', device_id: 'd1',
  });
  assert.equal(info?.action, 'void');
  assert.equal(info?.amount, 1500);
  assert.deepEqual(info?.levels, ['branch_manager']);
  assert.equal(parseLimitApproval({ approval_required: true, action: 'price.override' }), null);
  assert.equal(parseLimitApproval(undefined), null);
});

test('an approved request rides on the matching retry once, then is gone', () => {
  let now = 1_000;
  const s = createApprovalStore(() => now);
  s.set('req-1', 'void');
  assert.equal(s.headerFor('post', '/api/v1/t/pos/orders'), undefined, 'not on another action');
  assert.equal(s.headerFor('post', '/api/v1/t/pos/orders/o/void'), 'req-1');
  s.consumed('post', '/api/v1/t/pos/orders/o/void');
  assert.equal(s.headerFor('post', '/api/v1/t/pos/orders/o/void'), undefined);

  s.set('req-2', 'return');
  now += 31 * 60_000;
  assert.equal(s.headerFor('post', '/api/v1/t/pos/returns'), undefined, 'expires after 30 minutes');
});
