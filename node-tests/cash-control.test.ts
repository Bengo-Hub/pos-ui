// Close-of-day deposit instruction (C10): only a real instruction is shown after a close
// (src/lib/api/cash-control.ts instructionFrom).
// Run from pos-ui/: node --experimental-strip-types --test node-tests/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { instructionFrom } from '../src/lib/api/cash-control-shape.ts';

test('a close with an instruction shows it; without one, nothing', () => {
  const inst = { deposit_total: 8000, shortfall_total: 200, available_for_purchases: 1000, lines: [{ label: 'Rent', required: 8200, instructed: 8000, shortfall: 200 }] };
  assert.equal(instructionFrom({ drawer: {}, deposit_instruction: inst }), inst);
  assert.equal(instructionFrom({ drawer: {}, deposit_instruction: null }), null);
  assert.equal(instructionFrom({ session: {} }), null);
  assert.equal(instructionFrom(null), null);
  assert.equal(instructionFrom({ deposit_instruction: { deposit_total: 1 } }), null, 'malformed is ignored');
});
