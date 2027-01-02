// Live order lists (src/lib/pos/orders-live.ts).
// Run from pos-ui/: node --experimental-strip-types --test node-tests/

import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { reloadOrdersSoon } from '../src/lib/pos/orders-live.ts';

test('a burst of pushes reloads the order lists once, and a later push reloads them again', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const asked: string[] = [];
  const qc = {
    invalidateQueries: ({ queryKey }: { queryKey: string[] }) => {
      asked.push(queryKey[0]);
      return Promise.resolve();
    },
  } as unknown as Parameters<typeof reloadOrdersSoon>[0];

  reloadOrdersSoon(qc);
  mock.timers.tick(500);
  reloadOrdersSoon(qc); // does not push the reload back
  mock.timers.tick(250);
  assert.deepEqual(asked, ['pos-orders', 'pos-orders-summary', 'pos-tables']);
  mock.timers.tick(5_000);
  assert.equal(asked.length, 3);

  reloadOrdersSoon(qc);
  mock.timers.tick(750);
  assert.equal(asked.length, 6);
  mock.timers.reset();
});
