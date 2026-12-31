import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CATALOG_MAX_AGE_MS, catalogVersion, forgetSavedCatalog, markCatalogSaved, savedCatalog, savedRecently,
} from '../src/lib/pos/catalog-saved.ts';
import { retryAfterMs } from '../src/lib/api/retry-after.ts';

function useStorage(overrides: Partial<Storage> = {}) {
  const rows = new Map<string, string>();
  (globalThis as any).localStorage = {
    getItem: (k: string) => rows.get(k) ?? null,
    setItem: (k: string, v: string) => void rows.set(k, v),
    removeItem: (k: string) => void rows.delete(k),
    ...overrides,
  };
  return rows;
}

test('the saved version is kept per tenant and outlet', () => {
  useStorage();
  assert.equal(savedCatalog('t', 'a'), null);
  markCatalogSaved('t', 'a', '5-100-7', 1_000);
  markCatalogSaved('t', 'b', '5-100-8', 2_000);
  assert.deepEqual(savedCatalog('t', 'a'), { version: '5-100-7', at: 1_000 });
  assert.deepEqual(savedCatalog('t', 'b'), { version: '5-100-8', at: 2_000 });
  forgetSavedCatalog('t', 'a');
  assert.equal(savedCatalog('t', 'a'), null);
  assert.equal(savedCatalog('t', 'b')?.version, '5-100-8');
});

test('the next person on the till does not take over a list saved for someone else', () => {
  // Only some users receive cost prices, so the same server version is two different lists.
  assert.notEqual(catalogVersion('manager', '5-100-7'), catalogVersion('cashier', '5-100-7'));
  assert.equal(catalogVersion('cashier', '5-100-7'), catalogVersion('cashier', '5-100-7'));
});

test('a damaged entry or blocked storage counts as nothing saved', () => {
  const rows = useStorage();
  markCatalogSaved('t', 'a', 'v', 1);
  for (const bad of ['{', '{}', '"v"', '{"version":1,"at":1}', 'null']) {
    rows.set([...rows.keys()][0], bad);
    assert.equal(savedCatalog('t', 'a'), null, bad);
  }
  const blocked = () => { throw new Error('blocked'); };
  useStorage({ getItem: blocked, setItem: blocked, removeItem: blocked });
  assert.equal(savedCatalog('t', 'a'), null);
  assert.doesNotThrow(() => { markCatalogSaved('t', 'a', 'v'); forgetSavedCatalog('t', 'a'); });
});

test('the background pull leaves a recently saved list alone', () => {
  const now = 1_000_000_000;
  assert.equal(savedRecently(null, now), false);
  assert.equal(savedRecently({ version: 'v', at: now }, now), true);
  assert.equal(savedRecently({ version: 'v', at: now - CATALOG_MAX_AGE_MS + 1 }, now), true);
  assert.equal(savedRecently({ version: 'v', at: now - CATALOG_MAX_AGE_MS }, now), false);
  assert.equal(savedRecently({ version: 'v', at: now + 60_000 }, now), false, 'saved in the future');
});

test('a refused read waits as long as the server asks, up to ten seconds', () => {
  assert.equal(retryAfterMs('1'), 1_000);
  assert.equal(retryAfterMs('10'), 10_000);
  assert.equal(retryAfterMs('0'), 500);
  assert.equal(retryAfterMs('11'), null);
  for (const missing of [undefined, null, '', 'soon', '-1']) assert.equal(retryAfterMs(missing), 2_000);
});
