'use client';

import { useCallback, useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useAuthStore } from '@/store/auth';
import { useOutletFilterStore } from '@/store/outlet-filter';
import { useSyncOfflineOrders } from '@/hooks/use-sync-offline-orders';
import { useEffectiveOnline, isEffectivelyOnline } from '@/lib/connectivity';
import { refreshAllDatasets } from '@/lib/offline/datasets';
import { refreshStaffProfiles } from '@/lib/offline/staff-profiles';
import { revalidateFullCatalog, useEffectiveOutletID } from '@/hooks/usePOS';
import { registerBackgroundSync } from '@/lib/sw/register-sync';
import { isBackgroundSyncPaused, markCacheRefreshed, getLastCacheRefreshAt } from '@/lib/sync/sync-control';

/**
 * THE dedicated background sync job (mounted once in org-shell):
 *
 *  - PUSH every 10s while effectively online: drain the IndexedDB mutation queues
 *    (orders/payments/voids/returns/drawers/eTIMS) — provided by useSyncOfflineOrders,
 *    which also listens for the online event, SW Background Sync wake-ups and the
 *    manual "Sync now" trigger.
 *  - PULL every 5 min: refresh EVERY IndexedDB dataset (settings, tenders, categories,
 *    loyalty, recent orders — see OFFLINE_DATASETS), the staff-profile cache (offline
 *    PIN) and the full catalog. So the terminal keeps operating at IndexedDB speed and
 *    the server and UI stay in sync even on slow connections.
 *  - Immediate pull on reconnect and when the tab becomes visible again (min-gap
 *    guarded so tab-switching doesn't stampede the API).
 *  - Honors the manager pause switch from the sync-monitor page.
 */

export const CACHE_REFRESH_INTERVAL_MS = 5 * 60_000;
/** Visibility/reconnect triggers skip the refresh when one ran more recently than this. */
const MIN_REFRESH_GAP_MS = 60_000;

export function useBackgroundSync(): void {
  const qc = useQueryClient();
  const tenantID = useAuthStore((s) => s.user?.tenant_id ?? '');
  const outletID = useEffectiveOutletID();
  // Use case of the EFFECTIVE outlet (drill-down wins over the home outlet) — the dataset
  // use-case gates must follow the outlet actually being synced, not where the user logged in.
  const homeUseCase = useAuthStore((s) => s.outlet?.use_case);
  const drillUseCase = useOutletFilterStore((s) => s.selectedOutlet?.useCase);
  const useCase = drillUseCase ?? homeUseCase;
  const isOnline = useEffectiveOnline();
  const runningRef = useRef(false);

  // The push engine: 10s drain interval + online event + SW POS_SYNC + pos:sync-now.
  useSyncOfflineOrders();

  // Register the offline-shell SW + Background Sync tag (idempotent).
  useEffect(() => { registerBackgroundSync(); }, []);

  const refreshCaches = useCallback(async (force = false) => {
    if (!tenantID || runningRef.current) return;
    if (!isEffectivelyOnline() || isBackgroundSyncPaused()) return;
    // Persisted (localStorage) gate, not an in-memory ref: survives a component remount (dev
    // Fast Refresh, or simply this worker mounting again) AND is shared across multiple tabs
    // of the same device, so neither can defeat the 5-min cadence and hammer the server.
    if (!force && Date.now() - (getLastCacheRefreshAt() ?? 0) < MIN_REFRESH_GAP_MS) return;
    runningRef.current = true;
    markCacheRefreshed();
    try {
      await refreshAllDatasets(tenantID, outletID || undefined, qc, { force, useCase });
      await refreshStaffProfiles(tenantID, outletID || undefined).catch(() => {});
      // Never forced: the version check already reloads the catalog on a change, so this pull only
      // renews a list that was saved more than a few minutes ago.
      await revalidateFullCatalog(qc, tenantID, outletID || '');
    } finally {
      runningRef.current = false;
    }
  }, [tenantID, outletID, useCase, qc]);

  // 5-minute pull loop (+ immediate warm-up shortly after mount/login).
  useEffect(() => {
    if (!tenantID) return;
    const warmup = setTimeout(() => void refreshCaches(true), 4_000);
    const interval = setInterval(() => void refreshCaches(true), CACHE_REFRESH_INTERVAL_MS);
    return () => { clearTimeout(warmup); clearInterval(interval); };
  }, [tenantID, refreshCaches]);

  // Reconnect → refresh right away (the drain worker already handles the push side).
  useEffect(() => {
    if (isOnline) void refreshCaches();
  }, [isOnline, refreshCaches]);

  // Tab became visible after being backgrounded → catch up (min-gap guarded).
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible') void refreshCaches();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [refreshCaches]);

  // The offline queue just drained (C13 item 10): pull fresh stock so the till stops selling from
  // counts the offline sales already used, then report anything that went below zero, with a
  // link to the Sync Monitor where the report stays.
  useEffect(() => {
    const onDrained = async () => {
      if (!tenantID) return;
      await revalidateFullCatalog(qc, tenantID, outletID || '', { force: true }).catch(() => {});
      const { getCachedCatalog } = await import('@/lib/db/pos-db');
      const { oversoldItems } = await import('@/lib/sync/queue-rules');
      const { appendSyncLog } = await import('@/lib/db/kv-cache');
      const { saveOversellReport } = await import('@/lib/sync/oversell-report');
      const over = oversoldItems(await getCachedCatalog(tenantID, outletID || undefined));
      await saveOversellReport(tenantID, over.map((i) => ({ sku: i.sku, name: i.name, stock: i.stock_quantity ?? 0 })));
      if (over.length === 0) return;
      void appendSyncLog({
        direction: 'pull', entity: 'oversell',
        detail: `${over.length} item(s) below zero after offline sales: ${over.slice(0, 5).map((i) => `${i.name} (${i.stock_quantity})`).join(', ')}`,
        status: 'error',
      });
      const { toast } = await import('sonner');
      toast.warning(`${over.length} item(s) sold below zero while offline. Recount or receive stock.`, {
        action: {
          label: 'Review',
          // The Approvals page's Offline sales tab carries the oversell report (managers see it;
          // the Sync Monitor is platform diagnostics only).
          onClick: () => window.location.assign(`/${window.location.pathname.split('/')[1]}/approvals?tab=offline`),
        },
        duration: 15_000,
      });
    };
    const handler = () => void onDrained();
    window.addEventListener('pos:offline-drained', handler);
    return () => window.removeEventListener('pos:offline-drained', handler);
  }, [tenantID, outletID, qc]);

  // Manual "Refresh caches now" trigger (sync-monitor page).
  useEffect(() => {
    const onTrigger = () => void refreshCaches(true);
    window.addEventListener('pos:refresh-caches', onTrigger);
    return () => window.removeEventListener('pos:refresh-caches', onTrigger);
  }, [refreshCaches]);
}

/** Ask the mounted background sync to refresh all IndexedDB caches now. */
export function triggerCacheRefreshNow(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event('pos:refresh-caches'));
}
