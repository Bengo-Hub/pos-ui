// The inline <head> guard that reloads once when a /_next/static file from another build fails.
// Run from the app folder: node --experimental-strip-types --test node-tests/*.test.ts

import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { CHUNK_RELOAD_SCRIPT } from '../src/lib/chunk-reload.ts';

type Listener = (e: Record<string, unknown>) => void;
let listeners: Record<string, Listener[]>;
let store: Map<string, string>;
let reloads: number;
let nav: { onLine: boolean };

beforeEach(() => {
  listeners = {};
  store = new Map();
  reloads = 0;
  nav = { onLine: true };
  const win = {
    addEventListener: (type: string, fn: Listener) => (listeners[type] ??= []).push(fn),
  };
  const sessionStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
  };
  const location = { reload: () => void reloads++ };
  new Function('window', 'sessionStorage', 'location', 'navigator', CHUNK_RELOAD_SCRIPT)(win, sessionStorage, location, nav);
});

function fire(type: string, event: Record<string, unknown>) {
  for (const fn of listeners[type] ?? []) fn(event);
}
const failScript = (src: string) => fire('error', { target: { tagName: 'SCRIPT', src } });

test('reloads once when a Next chunk fails to load, never twice within 30 seconds', () => {
  failScript('https://example.com/_next/static/chunks/app/layout-7eb71bf1a633af40.js');
  failScript('https://example.com/_next/static/chunks/28-9e684816a8b5faa1.js');
  assert.equal(reloads, 1);
});

test('reloads when a Next stylesheet fails to load', () => {
  fire('error', { target: { tagName: 'LINK', href: 'https://example.com/_next/static/css/0a1b2c.css' } });
  assert.equal(reloads, 1);
});

test('ignores scripts that are not the app own chunks', () => {
  failScript('https://static.cloudflareinsights.com/beacon.min.js');
  assert.equal(reloads, 0);
});

test('reloads on a ChunkLoadError or a Turbopack chunk failure', () => {
  fire('unhandledrejection', { reason: { name: 'ChunkLoadError', message: 'Loading chunk 7177 failed.' } });
  assert.equal(reloads, 1);
  store.clear();
  fire('error', { target: {}, message: 'Uncaught Error: Failed to load chunk static/chunks/2jtvd4x0jiuvh.js' });
  assert.equal(reloads, 2);
});

test('does not reload while offline', () => {
  nav.onLine = false;
  failScript('https://example.com/_next/static/chunks/28-9e684816a8b5faa1.js');
  assert.equal(reloads, 0);
});
