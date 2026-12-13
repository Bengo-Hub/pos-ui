// C13 item 1: the service worker's route helpers (public/sw-routes.js). Before this the worker
// cached nothing at install and, offline, served ANY cached page for an unvisited route, so the
// till painted the wrong screen (e.g. the PIN page HTML at /demo/sell).
// Run from pos-ui/: node --experimental-strip-types --test node-tests/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const sw = require('../public/sw-routes.js');

test('shell routes are derived from the tenant slug', () => {
  const urls: string[] = sw.shellRoutes('demo');
  assert.ok(urls.includes('/demo/sell'));
  assert.ok(urls.includes('/demo/pin-login'));
  assert.ok(urls.includes('/demo/sync-monitor'));
  assert.deepEqual(sw.shellRoutes(''), []);
  assert.deepEqual(sw.shellRoutes('../x'), []);
});

test('fallback prefers the exact page, then the same tenant route, never another route', () => {
  const cached = ['/demo/pin-login', '/demo/sell', '/demo/orders/123'];
  assert.equal(sw.pickFallback('/demo/sell', cached), '/demo/sell');
  // A detail page offline falls back to its list page of the same section.
  assert.equal(sw.pickFallback('/demo/orders/999', cached), '/demo/orders/123');
  // An unvisited section gets the offline page, not some other screen.
  assert.equal(sw.pickFallback('/demo/reports', cached), sw.OFFLINE_URL);
  assert.equal(sw.pickFallback('/other/sell', cached), sw.OFFLINE_URL);
});

test('asset urls are read from a page so its chunks are precached with it', () => {
  const html = `<html><head><link rel="stylesheet" href="/_next/static/css/a.css">
    <script src="/_next/static/chunks/b.js" async></script>
    <script src="https://cdn.example.com/x.js"></script></head></html>`;
  assert.deepEqual(sw.extractAssetUrls(html).sort(), ['/_next/static/chunks/b.js', '/_next/static/css/a.css']);
});
