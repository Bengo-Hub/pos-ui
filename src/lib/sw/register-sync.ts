/**
 * Registers the offline-shell service worker (public/sw.js) and a Background Sync tag so the
 * SW retries sync-pos-data when connectivity returns.
 *
 * The SW must be registered explicitly: Next 16 builds with Turbopack, under which
 * @ducanh2912/next-pwa does not run, so nothing auto-registers a worker. Without this the
 * PWA has no offline shell and a reload during an outage shows a blank page.
 *
 * Falls back gracefully where SyncManager is unavailable (iOS Safari, older browsers).
 */
/** localStorage key set when the browser refused persistent storage. */
export const STORAGE_REFUSED_KEY = 'pos_storage_persist_refused';

/**
 * Ask the browser to keep IndexedDB (the offline queue) under storage pressure (C13 item 12). A
 * refusal is remembered and logged to the Sync Monitor, and the cashier is told once, so unsynced
 * sales are not silently at risk of being evicted.
 */
export async function ensurePersistentStorage(): Promise<boolean> {
  const storage = typeof navigator !== 'undefined' ? navigator.storage : undefined;
  if (!storage?.persist) return false;
  try {
    if (storage.persisted && (await storage.persisted())) {
      localStorage.removeItem(STORAGE_REFUSED_KEY);
      return true;
    }
    if (await storage.persist()) {
      localStorage.removeItem(STORAGE_REFUSED_KEY);
      return true;
    }
  } catch {
    // treated as refused below
  }
  if (!localStorage.getItem(STORAGE_REFUSED_KEY)) {
    localStorage.setItem(STORAGE_REFUSED_KEY, new Date().toISOString());
    const { appendSyncLog } = await import('@/lib/db/kv-cache');
    void appendSyncLog({
      direction: 'push', entity: 'storage', status: 'error',
      detail: 'The browser did not grant persistent storage; install the app so offline sales are kept under low disk space',
    });
    const { toast } = await import('sonner');
    toast.warning('This browser may clear offline data when the disk is nearly full. Install the POS app to keep offline sales safe.', { duration: 12_000 });
  }
  return false;
}

export async function registerBackgroundSync(): Promise<void> {
  if (typeof window === 'undefined') return;
  if (!('serviceWorker' in navigator)) return;
  // Don't cache dev assets — only run the offline shell in production builds.
  // NEXT_PUBLIC_ENABLE_SW=1 opts a dev build in so offline behavior is testable locally.
  if (process.env.NODE_ENV !== 'production' && process.env.NEXT_PUBLIC_ENABLE_SW !== '1') return;

  try {
    // Register (or reuse) the offline-shell worker at the app root scope.
    await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    const reg = await navigator.serviceWorker.ready;

    if ('SyncManager' in window) {
      // @ts-expect-error SyncManager types not in all TS libs
      await reg.sync.register('sync-pos-data').catch(() => {});
    }
    // Precache this tenant's till screens so they paint offline before they are visited.
    const slug = window.location.pathname.split('/').filter(Boolean)[0];
    if (slug) (reg.active ?? navigator.serviceWorker.controller)?.postMessage({ type: 'PRECACHE_ROUTES', slug });
    await ensurePersistentStorage();
  } catch {
    // Registration failures are non-fatal — the app still works online, and offline order
    // creation still queues to IndexedDB while the tab stays open.
  }
}
