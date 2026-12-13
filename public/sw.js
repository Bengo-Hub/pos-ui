/* eslint-disable no-restricted-globals */
// Media cache (images from our API /media and /_next/image): see sw-media.js.
importScripts('/sw-media.js');
// Route helpers (shell routes, offline fallback choice, asset urls): see sw-routes.js.
importScripts('/sw-routes.js');
//
// Hand-written offline-first service worker for the POS PWA.
//
// Why hand-written: Next.js 16 builds with Turbopack, and @ducanh2912/next-pwa is a webpack
// plugin — it does NOT run under Turbopack, so no SW was being generated and /sw.js fell
// through to the tenant router (→ blank page on any reload during an outage). This static
// file is served at /sw.js (public/ assets bypass app routing) and gives the terminal a real
// offline shell so a reload mid-outage still boots and reads the offline queue from IndexedDB.
//
// Strategy:
//   - navigations (document): network-first RACED against a short timeout, fall back to the
//     cached document for that URL (then to any cached navigation) — this is what stops both
//     the blank screen offline AND the long hang on weak-but-connected wifi.
//   - /_next/static + assets: cache-first (immutable, content-hashed).
//   - /api + cross-origin: network-only (the app handles offline via IndexedDB; never cache
//     API responses or auth redirects).
//   - sync / periodicsync 'sync-pos-data': wake open clients to drain the offline queue.

// v3 (2026-07-15): force stale document caches out — terminals holding pre-cost-fix bundles
// kept serving old JS (missing offline cost/tax mappers + old outlet switcher) on weak wifi.
// v4 (2026-12-09, C13 item 1): precache the offline page at install and the till's shell routes
// (with their chunks) when the app names its tenant; an unvisited route offline gets the offline
// page instead of another screen's cached HTML.
const VERSION = 'pos-sw-v4';
const DOC_CACHE = `${VERSION}-documents`;
const ASSET_CACHE = `${VERSION}-assets`;

// A reload on weak wifi must paint from cache in seconds, not wait out the browser's own
// network timeout. Only applies when a cached document exists to fall back to.
const NAV_TIMEOUT_MS = 3500;

self.addEventListener('install', (event) => {
  self.skipWaiting();
  // The app shell that never depends on a tenant: the offline page.
  event.waitUntil(
    caches.open(DOC_CACHE).then((cache) => cache.add(new Request(self.swRoutes.OFFLINE_URL, { cache: 'reload' }))).catch(() => {}),
  );
});

// Precache a tenant's shell routes and the chunks they load. The page posts
// { type: 'PRECACHE_ROUTES', slug } once it knows the tenant (lib/sw/register-sync.ts). Routes
// already cached are refreshed only when the network answers; failures are ignored.
async function precacheRoutes(slug) {
  const docs = await caches.open(DOC_CACHE);
  const assets = await caches.open(ASSET_CACHE);
  for (const path of self.swRoutes.shellRoutes(slug)) {
    try {
      const res = await fetch(path, { credentials: 'include', redirect: 'follow' });
      if (!res || res.status !== 200 || res.type !== 'basic' || res.redirected) continue;
      const html = await res.clone().text();
      await docs.put(path, res);
      for (const asset of self.swRoutes.extractAssetUrls(html)) {
        if (!(await assets.match(asset))) {
          const a = await fetch(asset).catch(() => null);
          if (a && a.status === 200) await assets.put(asset, a);
        }
      }
    } catch {
      // offline or refused: keep whatever is cached
    }
  }
}

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => !k.startsWith(VERSION) && k !== MEDIA_CACHE).map((k) => caches.delete(k)));
      await self.clients.claim();
    })(),
  );
});

// Let the update banner activate a waiting worker immediately.
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
  if (event.data && event.data.type === 'PRECACHE_ROUTES') event.waitUntil(precacheRoutes(event.data.slug));
});

function isAsset(url) {
  return (
    url.pathname.startsWith('/_next/static/') ||
    url.pathname.startsWith('/icons/') ||
    /\.(?:js|css|woff2?|ttf|otf|png|jpg|jpeg|svg|gif|webp|ico)$/.test(url.pathname)
  );
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  // Only handle same-origin requests; let API/cross-origin go straight to the network.
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return;

  // Navigations (full document loads / reloads) → network-first with cached-document fallback,
  // raced against NAV_TIMEOUT_MS when a cached copy exists (weak wifi ⇒ fast cache paint; the
  // network fetch still completes in the background and refreshes the cache for next time).
  if (request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        const cache = await caches.open(DOC_CACHE);
        const cachedDoc = async () => {
          // Prefer the exact URL, then a cached page of the same tenant section, then the
          // offline page. Another section's HTML is never served: it carries that screen's
          // data and painted the wrong page offline.
          const exact = await cache.match(request, { ignoreSearch: true });
          if (exact) return exact;
          const paths = (await cache.keys()).map((r) => new URL(r.url).pathname);
          const pick = self.swRoutes.pickFallback(url.pathname, paths);
          return (await cache.match(pick, { ignoreSearch: true })) || (await cache.match(self.swRoutes.OFFLINE_URL));
        };

        const networkFetch = (async () => {
          const fresh = await fetch(request);
          // Cache successful HTML responses by URL so an offline reload can serve them back.
          if (fresh && fresh.status === 200 && fresh.type === 'basic') {
            cache.put(request, fresh.clone());
          }
          return fresh;
        })();

        try {
          // Race only when a real page for this route is cached; the offline page alone must not
          // replace a slow first load of a new route.
          const cachedPaths = (await cache.keys()).map((r) => new URL(r.url).pathname);
          const hasCached = !!(await cache.match(request, { ignoreSearch: true })) ||
            self.swRoutes.pickFallback(url.pathname, cachedPaths) !== self.swRoutes.OFFLINE_URL;
          if (!hasCached) return await networkFetch; // nothing to fall back to — let it ride

          const timeout = new Promise((resolve) => setTimeout(() => resolve('timeout'), NAV_TIMEOUT_MS));
          const winner = await Promise.race([networkFetch.catch(() => 'error'), timeout]);
          if (winner !== 'timeout' && winner !== 'error') return winner;
          // Slow or failed network — serve cache now; keep the fetch alive to refresh the cache.
          networkFetch.catch(() => {});
          const doc = await cachedDoc();
          if (doc) return doc;
          return await networkFetch; // cache raced away — fall through to the network after all
        } catch {
          const doc = await cachedDoc();
          if (doc) return doc;
          return new Response(
            '<!doctype html><meta charset="utf-8"><title>Offline</title><body style="font-family:system-ui;padding:2rem">Offline — reopen when connection returns.</body>',
            { headers: { 'Content-Type': 'text/html' }, status: 200 },
          );
        }
      })(),
    );
    return;
  }

  // Static assets → cache-first (content-hashed, safe to serve stale).
  if (isAsset(url)) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(ASSET_CACHE);
        const cached = await cache.match(request);
        if (cached) return cached;
        try {
          const fresh = await fetch(request);
          if (fresh && fresh.status === 200) cache.put(request, fresh.clone());
          return fresh;
        } catch {
          return cached || Response.error();
        }
      })(),
    );
  }
});

// Background Sync bridge — when connectivity returns the browser fires this; wake open clients
// so the in-page sync worker drains the IndexedDB queue. With the till closed (C13 item 12) the
// worker cannot replay sales itself (the session token lives in the page), so it shows a
// notification that opens the till, which then drains at once.
async function wakeClientsToSync() {
  const clients = await self.clients.matchAll({ includeUncontrolled: true, type: 'window' });
  if (clients.length > 0) {
    clients.forEach((c) => c.postMessage({ type: 'POS_SYNC' }));
    return;
  }
  if (self.registration.showNotification && self.Notification && self.Notification.permission === 'granted') {
    await self.registration.showNotification('Offline sales waiting to sync', {
      body: 'The connection is back. Open the POS to send the sales made offline.',
      tag: 'pos-offline-sync',
      renotify: false,
    });
  }
}

self.addEventListener('notificationclick', (event) => {
  if (event.notification.tag !== 'pos-offline-sync') return;
  event.notification.close();
  event.waitUntil(self.clients.openWindow('/'));
});

self.addEventListener('sync', (event) => {
  if (event.tag === 'sync-pos-data') event.waitUntil(wakeClientsToSync());
});

self.addEventListener('periodicsync', (event) => {
  if (event.tag === 'sync-pos-data') event.waitUntil(wakeClientsToSync());
});
