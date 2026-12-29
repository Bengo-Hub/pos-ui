'use client';

import { useEffect, useRef, useState, useCallback } from 'react';
import { useEffectiveOnline, isEffectivelyOnline } from '@/lib/connectivity';
import { useAuthStore } from '@/store/auth';
import { useQueryClient } from '@tanstack/react-query';
import { apiClient } from '@/lib/api/client';
import { reportAuthSyncBlocked, reportAuthSyncCleared } from '@/lib/sync/auth-sync-state';
import { isTerminalReplayStatus } from '@/lib/sync/replay-status';
import { offlineOrderLabel } from '@/hooks/usePOS';
import { toast } from 'sonner';
import { v4 as uuidv4 } from 'uuid';
import {
  getPendingSyncOrders,
  markOrderSynced,
  markOrderSyncFailed,
  getPendingSyncPayments,
  markPaymentSynced,
  markPaymentSyncFailed,
  getPendingSyncVoids,
  markVoidSynced,
  markVoidSyncFailed,
  getPendingSyncReturns,
  markReturnSynced,
  markReturnSyncFailed,
  getPendingSyncDrawerSessions,
  markDrawerSessionSynced,
  markDrawerSessionSyncFailed,
  getPendingSyncDrawerCloses,
  markDrawerCloseSynced,
  markDrawerCloseSyncFailed,
  resolveServerOrderId,
  resolveServerDrawerId,
  getPendingSyncLineAdds,
  markLinesAddSynced,
  markLinesAddSyncFailed,
  getQueuedPaymentsForLocalOrder,
  getOfflineOrderByLocalId,
  saveDraftLinesAdd,
  requeueLandedReplays,
  pruneSyncedRows,
} from '@/lib/db/pos-db';
import { paymentIdempotencyKey, shouldPostBundledPayment, linesMissingOnServer } from '@/lib/sync/queue-rules';

/**
 * Background sync worker — drains all IndexedDB queues when connectivity is restored.
 *
 * Drain order (dependency-respecting): a payment/void/return of a locally-created order
 * needs that order's server id first, so orders sync before anything that references them.
 *  1. drawer sessions (open)  → create on server
 *  2. orders                  → create on server (idempotent via Idempotency-Key/client_reference)
 *  3. payments                → record (local_order_id remapped to the now-synced server id)
 *  4. voids                   → apply
 *  5. returns                 → apply
 *  6. drawer closes           → close on server
 *  7. eTIMS queue             → forward to treasury
 *
 * Every replay carries an Idempotency-Key so a retried request can never double-apply (pos-api
 * refuses a reused key with a different body, 422). Failures back off (retryable) or dead-letter
 * (terminal 4xx) via the queue helpers. Add-to-bill batches drain right after orders.
 *
 * Mounted once by useBackgroundSync (lib/sync/background-sync.ts) in the org shell. Only one tab
 * drains at a time (navigator.locks). Exposes syncNow() so the service worker's Background Sync
 * and the Sync Monitor's "Sync now" can trigger a drain too.
 */
export function useSyncOfflineOrders() {
  const isOnline = useEffectiveOnline();
  const tenantID = useAuthStore((s) => s.user?.tenant_id ?? '');
  const syncingRef = useRef(false);
  const qc = useQueryClient();

  const drainQueues = useCallback(async () => {
    {
      // Cookie session: an sso tab that reloaded offline runs from cache with no token. Get one
      // first; with none yet (still unreachable), the queue waits for the next pass.
      const { cookieMode } = await import('@/lib/auth/session-mode');
      if (cookieMode() && !apiClient.getAccessToken()) {
        const { refreshAccessToken } = await import('@/lib/auth/token-refresh');
        const token = await refreshAccessToken();
        if (!token) return;
        apiClient.setAccessToken(token);
      }
      // An offline PIN session has no server token yet: never replay with it (every request
      // would 401). The sync banner asks for a sign-in; the queue drains right after. C13 item 11.
      const { isOfflineSessionToken } = await import('@/lib/auth/offline-session');
      if (isOfflineSessionToken(apiClient.getAccessToken())) {
        reportAuthSyncBlocked();
        return;
      }
      // Optimistic clear — re-set by isTerminal() below if this pass still hits a 401/403.
      // A fresh pass re-evaluates from scratch rather than latching on a stale block forever.
      reportAuthSyncCleared();
      // Bills an older pos-api refused although they had landed go round once more.
      const requeued = await requeueLandedReplays(uuidv4).catch(() => 0);
      if (requeued > 0) logPush('order', `Sending ${requeued} rejected record(s) again`);
      // Each syncX returns how many queued items it attempted. Queues are usually empty
      // (nothing offline happened recently), so the common case is a handful of cheap Dexie
      // reads with ZERO network calls — only invalidate (forcing a drawer/orders refetch)
      // when something actually synced, instead of hammering the server every 10s for nothing.
      const synced =
        (await syncDrawerSessions(tenantID)) +
        (await syncOrders(tenantID)) +
        (await syncLineAdds(tenantID)) +
        (await syncPayments(tenantID)) +
        (await syncVoids(tenantID)) +
        (await syncReturns(tenantID)) +
        (await syncDrawerCloses(tenantID));

      if (synced > 0) {
        qc.invalidateQueries({ queryKey: ['pos-orders'] });
        qc.invalidateQueries({ queryKey: ['pos-drawer-current'] });
        qc.invalidateQueries({ queryKey: ['pos-sync-status'] });
        // Once the queue has drained (C13 item 10): refresh stock so the till stops selling
        // from counts the offline sales already used, and report what went below zero.
        if ((await getSyncStatusCountsSafe()).pending === 0) {
          window.dispatchEvent(new CustomEvent('pos:offline-drained', { detail: { synced } }));
        }
      }
      // Synced history is kept a week for the Sync Monitor, then removed (C13 item 6).
      if (Date.now() - lastPruneAt > PRUNE_EVERY_MS) {
        lastPruneAt = Date.now();
        const removed = await pruneSyncedRows().catch(() => 0);
        if (removed > 0) logPush('prune', `Removed ${removed} synced record(s) older than 7 days`);
      }
    }
  }, [tenantID, qc]);

  const runSync = useCallback(async () => {
    const { isBackgroundSyncPaused } = await import('@/lib/sync/sync-control');
    if (!tenantID || syncingRef.current || !isEffectivelyOnline() || isBackgroundSyncPaused()) return;
    syncingRef.current = true;
    try {
      // One drain across every open tab (C13 item 7): two tabs draining the same IndexedDB queue
      // raced each other into duplicate posts that only the server's idempotency store caught.
      // A tab that finds the lock held skips this pass; the holder drains for everyone.
      await withDrainLock(drainQueues);
    } finally {
      syncingRef.current = false;
    }
  }, [tenantID, drainQueues]);

  useEffect(() => {
    if (!isOnline || !tenantID) return;
    // 1.5 s delay to let the network settle after a reconnect transient.
    const initial = setTimeout(runSync, 1500);
    // Periodic re-drain so items that hit a transient failure (e.g. the network still settling
    // right after reconnect) and backed off are retried — without this a single transient error
    // on reconnect strands the queue until the next online event or manual trigger.
    const interval = setInterval(runSync, 10_000);
    return () => {
      clearTimeout(initial);
      clearInterval(interval);
    };
  }, [isOnline, tenantID, runSync]);

  // Let the service worker (Background Sync) ask the page to drain when it regains focus.
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
    const onMsg = (e: MessageEvent) => {
      if (e.data?.type === 'POS_SYNC') void runSync();
    };
    navigator.serviceWorker.addEventListener('message', onMsg);
    return () => navigator.serviceWorker.removeEventListener('message', onMsg);
  }, [runSync]);

  // Manual trigger (e.g. the "Retry" button on the dead-letter panel) → drain now.
  useEffect(() => {
    const onTrigger = () => void runSync();
    window.addEventListener('pos:sync-now', onTrigger);
    return () => window.removeEventListener('pos:sync-now', onTrigger);
  }, [runSync]);

  return { syncNow: runSync };
}

/** Ask the mounted sync worker to drain the queues now. */
export function triggerSyncNow() {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event('pos:sync-now'));
}

// ── Helpers ──────────────────────────────────────────────────────────────────────

const PRUNE_EVERY_MS = 60 * 60 * 1000;
let lastPruneAt = 0;

/** The drain lock shared by every tab of this origin. */
export const DRAIN_LOCK_NAME = 'pos-offline-drain';

/**
 * Run fn holding the cross-tab drain lock (Web Locks API). ifAvailable makes a second tab skip
 * the pass instead of queueing behind the first. Browsers without navigator.locks run fn as
 * before (the per-tab guard still applies).
 */
export async function withDrainLock(fn: () => Promise<void>): Promise<void> {
  const locks = typeof navigator !== 'undefined' ? (navigator as Navigator & { locks?: LockManager }).locks : undefined;
  if (!locks?.request) {
    await fn();
    return;
  }
  await locks.request(DRAIN_LOCK_NAME, { ifAvailable: true }, async (lock) => {
    if (!lock) return; // another tab is draining
    await fn();
  });
}

async function getSyncStatusCountsSafe() {
  const { getSyncStatusCounts } = await import('@/lib/db/pos-db');
  return getSyncStatusCounts().catch(() => ({ pending: 1, deadLetter: 0 }));
}

/** Idempotency-Key header so a replayed request is deduped server-side. */
function idem(key: string) {
  return { headers: { 'Idempotency-Key': key } };
}

/**
 * Whether a failed replay is permanent (isTerminalReplayStatus: a 4xx validation error, except
 * 401/403/408/409/429). 401/403 also flag the auth-blocked banner and keep retrying, since an
 * expired terminal JWT clears the moment a human signs in again.
 */
function isTerminal(err: any): boolean {
  const s = err?.response?.status;
  if (s === 401 || s === 403) reportAuthSyncBlocked();
  return isTerminalReplayStatus(s);
}

function errMsg(err: any): string {
  return err?.response?.data?.error ?? err?.message ?? 'sync failed';
}

/**
 * The tenant a queued record syncs under. Legacy rows saved before tenant_id was recorded
 * have no tenant_id key and fall back to the signed-in tenant. A record whose tenant_id key
 * is present but empty returns undefined: it is left queued and never posted, so it cannot
 * land in the wrong tenant.
 */
function recordTenant(record: object, kind: string, fallback: string): string | undefined {
  if (!('tenant_id' in record)) return fallback;
  const tid = (record as { tenant_id?: string }).tenant_id;
  if (tid) return tid;
  console.warn(`[offline-sync] queued ${kind} has an empty tenant_id; left queued, not posted`);
  return undefined;
}

/** Sync-monitor activity feed — every replayed (or failed) push is logged, best-effort. */
function logPush(entity: string, detail: string, err?: any) {
  void import('@/lib/db/kv-cache').then(({ appendSyncLog }) =>
    appendSyncLog({
      direction: 'push',
      entity,
      detail,
      status: err ? 'error' : 'ok',
      error: err ? errMsg(err) : undefined,
    }),
  );
}

// ── Drawer session sync ────────────────────────────────────────────────────────

async function syncDrawerSessions(tenantID: string): Promise<number> {
  let attempted = 0;
  for (const session of await getPendingSyncDrawerSessions()) {
    // Each record carries the tenant it was created under; never re-stamp it.
    const tid = recordTenant(session, 'drawer session', tenantID);
    if (!tid) continue;
    attempted++;
    try {
      const res: any = await apiClient.post(
        `/api/v1/${tid}/pos/drawers/open`,
        { outletId: session.outlet_id, startingCash: session.starting_cash },
        idem(session.local_id),
      );
      await markDrawerSessionSynced(session.local_id, res?.id ?? '');
      logPush('drawer_open', `Float ${session.starting_cash.toFixed(2)}`);
    } catch (err: any) {
      await markDrawerSessionSyncFailed(session.local_id, errMsg(err), isTerminal(err));
      logPush('drawer_open', `Float ${session.starting_cash.toFixed(2)}`, err);
    }
  }
  return attempted;
}

// ── Order sync ─────────────────────────────────────────────────────────────────

async function syncOrders(tenantID: string): Promise<number> {
  let attempted = 0;
  for (const order of await getPendingSyncOrders()) {
    // Each record carries the tenant it was created under; never re-stamp it.
    const tid = recordTenant(order, 'order', tenantID);
    if (!tid) continue;
    attempted++;
    try {
      const res: any = await apiClient.post(
        `/api/v1/${tid}/pos/orders`,
        {
          outlet_id: order.outlet_id,
          currency: order.currency,
          lines: order.lines,
          client_reference: order.local_id,
          offline_created_at: order.created_at,
          // Credit the sale to whoever rang it up, not whoever is logged in now (pos-api
          // verifies the id is an active staff member and records both).
          offline: order.rung_up_by_user_id
            ? {
                rung_up_by_user_id: order.rung_up_by_user_id,
                rung_up_by_name: order.rung_up_by_name,
                client_id: order.rung_up_device?.client_id,
                device_name: order.rung_up_device?.device_name,
                user_agent: order.rung_up_device?.user_agent,
              }
            : undefined,
          order_subtype: order.order_subtype,
          customer_name: order.customer_name,
          customer_phone: order.customer_phone,
          // Same fields the online path sends, so a synced dine-in order keeps its table,
          // covers, discount and charges (absent on rows queued by older builds).
          device_id: order.device_id,
          table_id: order.table_id,
          covers_count: order.covers_count,
          served_by_user_id: order.served_by_user_id,
          age_verified: order.age_verified,
          discount_amount: order.discount_amount,
          discount_reason: order.discount_reason,
          promotion_id: order.promotion_id,
          order_tax_amount: order.order_tax_amount,
          charges: order.charges,
          approval_token: order.approval_token,
          approval_code: order.approval_code,
          metadata: order.metadata,
          source: order.source,
          business_date: order.business_date,
          replaces_client_reference: order.replaces_client_reference,
        },
        idem(order.local_id),
      );
      const serverOrderId: string = res?.id ?? res?.order_id ?? '';
      const serverOrderNumber: string = res?.order_number ? String(res.order_number) : '';
      await markOrderSynced(order.local_id, serverOrderId, serverOrderNumber);
      // Items added to this bill while it was queued, or while it was being sent, that the
      // server's order lacks. Re-read the row: it was loaded before the request.
      const latest = await getOfflineOrderByLocalId(order.local_id);
      const missing = linesMissingOnServer(latest?.lines ?? order.lines, res?.edges?.lines ?? res?.lines ?? []);
      if (serverOrderId && missing.length > 0) {
        await saveDraftLinesAdd({
          local_id: uuidv4(),
          tenant_id: tid,
          server_order_id: serverOrderId,
          lines: missing,
          created_at: new Date().toISOString(),
          synced: false,
        });
      }
      logPush('order', `Sale ${order.currency} ${order.total_amount.toFixed(2)}`);
      // The chit for this bill was printed with a provisional label; record the mapping so staff
      // can match the paper ticket to the real bill.
      if (serverOrderNumber) {
        logPush('order', `${offlineOrderLabel(order.local_id)} is now #${serverOrderNumber}`);
      }

      // Record a payment bundled with the order at creation time (older builds), unless the order
      // also has its own queued payment, which covers it (C13 item 5: both used to post).
      if (serverOrderId && order.pending_payment &&
          shouldPostBundledPayment(order, await getQueuedPaymentsForLocalOrder(order.local_id))) {
        try {
          await apiClient.post(
            `/api/v1/${tid}/pos/orders/${serverOrderId}/payments/intent`,
            {
              tenderMethod: order.pending_payment.tender_method,
              tenderId: order.pending_payment.tender_id,
              amount: order.pending_payment.amount,
              currency: order.currency,
              externalRef: order.pending_payment.external_ref,
              paymentLabel: order.pending_payment.payment_label,
              offlineCollectedBy: order.rung_up_by_user_id,
            },
            idem(`pay-${order.local_id}`),
          );
        } catch {
          // Non-fatal — a separately-queued payment (via syncPayments) will cover it.
        }
      }
    } catch (err: any) {
      await markOrderSyncFailed(order.local_id, errMsg(err), isTerminal(err));
      logPush('order', `Sale ${order.currency} ${order.total_amount.toFixed(2)}`, err);
    }
  }
  return attempted;
}

// ── Payment sync ───────────────────────────────────────────────────────────────

async function syncPayments(tenantID: string): Promise<number> {
  let attempted = 0;
  for (const payment of await getPendingSyncPayments()) {
    // Resolve the server order id: either it already exists, or the order was created
    // offline and we look up the id it got when it synced. If still unresolved, skip —
    // the order hasn't synced yet (or failed); we retry on the next pass (not counted as
    // "attempted" — nothing actually happened, so it shouldn't force a query invalidation).
    let orderId = payment.server_order_id;
    if (!orderId && payment.local_order_id) {
      orderId = await resolveServerOrderId(payment.local_order_id);
    }
    if (!orderId) continue;
    // Legacy rows queued before tenant_id was recorded fall back to the signed-in tenant.
    const tid = recordTenant(payment, 'payment', tenantID);
    if (!tid) continue;
    attempted++;

    try {
      await apiClient.post(
        `/api/v1/${tid}/pos/orders/${orderId}/payments/intent`,
        {
          tenderMethod: payment.tender_method,
          tenderId: payment.tender_id,
          amount: payment.amount,
          currency: payment.currency,
          externalRef: payment.external_ref,
          amountTendered: payment.amount_tendered,
          paymentLabel: payment.payment_label,
          offlineCollectedBy: payment.collected_by_user_id,
          paymentDueDate: payment.payment_due_date,
          creditNotes: payment.credit_notes,
          offlineCreditCheck: payment.offline_credit_check,
        },
        // Each payment has its own uuid key; rows from older builds keep their original key.
        idem(paymentIdempotencyKey(payment, orderId)),
      );
      await markPaymentSynced(payment.id!);
      logPush('payment', `${payment.tender_method} ${payment.amount.toFixed(2)}`);
    } catch (err: any) {
      const terminal = isTerminal(err);
      await markPaymentSyncFailed(payment.id!, errMsg(err), terminal);
      logPush('payment', `${payment.tender_method} ${payment.amount.toFixed(2)}`, err);
      // A rejected payment is never retried on its own; tell the cashier now, not only through
      // the sync status pill, so the money can be collected again or the entry fixed.
      if (terminal) {
        toast.error(`A queued ${payment.tender_method} payment of ${payment.amount.toFixed(2)} was rejected: ${errMsg(err)}. Review it under sync status.`);
      }
    }
  }
  return attempted;
}

// ── Add-to-bill sync ───────────────────────────────────────────────────────────

/** Replays items added to a bill while offline. Runs after syncOrders so a bill created offline
 *  has its server id first; the batch key and per-line client_line_id make the add exactly-once.
 *  Retries use the shared backoff/dead-letter rules (nextRetryState). */
async function syncLineAdds(tenantID: string): Promise<number> {
  let attempted = 0;
  for (const a of await getPendingSyncLineAdds()) {
    let orderId = a.server_order_id;
    if (!orderId && a.local_order_id) orderId = await resolveServerOrderId(a.local_order_id);
    if (!orderId) continue;
    const tid = recordTenant(a, 'lines_add', tenantID);
    if (!tid) continue;
    attempted++;
    try {
      await apiClient.post(`/api/v1/${tid}/pos/orders/${orderId}/lines`, { lines: a.lines }, idem(a.local_id));
      await markLinesAddSynced(a.id!);
      logPush('lines_add', `Added ${a.lines.length} item(s) to bill`);
    } catch (err: any) {
      await markLinesAddSyncFailed(a.id!, errMsg(err), isTerminal(err));
      logPush('lines_add', `Added ${a.lines.length} item(s) to bill`, err);
    }
  }
  return attempted;
}

// ── Void sync ──────────────────────────────────────────────────────────────────

async function syncVoids(tenantID: string): Promise<number> {
  let attempted = 0;
  for (const v of await getPendingSyncVoids()) {
    let orderId = v.server_order_id;
    if (!orderId && v.local_order_id) orderId = await resolveServerOrderId(v.local_order_id);
    if (!orderId) continue;
    const tid = recordTenant(v, 'void', tenantID);
    if (!tid) continue;
    attempted++;
    try {
      if (v.line_id) {
        await apiClient.post(
          `/api/v1/${tid}/pos/orders/${orderId}/lines/${v.line_id}/void`,
          { reason: v.reason, approval_token: v.approval_token },
          idem(v.local_id),
        );
      } else {
        await apiClient.patch(
          `/api/v1/${tid}/pos/orders/${orderId}/void`,
          { reason: v.reason, reason_code: v.reason_code, approval_token: v.approval_token },
          idem(v.local_id),
        );
      }
      await markVoidSynced(v.id!);
      logPush('void', v.line_id ? 'Line void' : 'Order void');
    } catch (err: any) {
      await markVoidSyncFailed(v.id!, errMsg(err), isTerminal(err));
      logPush('void', v.line_id ? 'Line void' : 'Order void', err);
    }
  }
  return attempted;
}

// ── Return sync ────────────────────────────────────────────────────────────────

async function syncReturns(tenantID: string): Promise<number> {
  let attempted = 0;
  for (const r of await getPendingSyncReturns()) {
    let orderId = r.server_order_id;
    if (!orderId && r.local_order_id) orderId = await resolveServerOrderId(r.local_order_id);
    if (!orderId) continue;
    const tid = recordTenant(r, 'return', tenantID);
    if (!tid) continue;
    attempted++;
    try {
      await apiClient.post(
        `/api/v1/${tid}/pos/orders/${orderId}/returns`,
        {
          outlet_id: r.outlet_id,
          return_type: r.return_type,
          reason: r.reason,
          reason_code: r.reason_code,
          refund_channel: r.refund_channel,
          lines: r.lines,
        },
        idem(r.local_id),
      );
      await markReturnSynced(r.id!);
      logPush('return', `Return ${r.refund_amount.toFixed(2)}`);
    } catch (err: any) {
      await markReturnSyncFailed(r.id!, errMsg(err), isTerminal(err));
      logPush('return', `Return ${r.refund_amount.toFixed(2)}`, err);
    }
  }
  return attempted;
}

// ── Drawer close sync ──────────────────────────────────────────────────────────

async function syncDrawerCloses(tenantID: string): Promise<number> {
  let attempted = 0;
  for (const close of await getPendingSyncDrawerCloses()) {
    // A close against a drawer opened offline waits until the session syncs and the local
    // drawer id resolves to a server id.
    let drawerId = close.server_drawer_id;
    if (!drawerId && close.local_drawer_id) {
      // The drawer was opened offline; use the server id it got when its session synced.
      drawerId = await resolveServerDrawerId(close.local_drawer_id);
    }
    if (!drawerId) continue; // session not synced yet — retry next pass
    const tid = recordTenant(close, 'drawer close', tenantID);
    if (!tid) continue;
    attempted++;

    try {
      await apiClient.post(
        `/api/v1/${tid}/pos/drawers/${drawerId}/close`,
        { endingCash: close.ending_cash },
        idem(`close-${drawerId}`),
      );
      await markDrawerCloseSynced(close.id!);
      logPush('drawer_close', `Ending ${close.ending_cash.toFixed(2)}`);
    } catch (err: any) {
      await markDrawerCloseSyncFailed(close.id!, errMsg(err), isTerminal(err));
      logPush('drawer_close', `Ending ${close.ending_cash.toFixed(2)}`, err);
    }
  }
  return attempted;
}

/**
 * Lightweight reactive snapshot of how many items are still queued — drives the header
 * pending-sync badge. Polls IndexedDB on an interval and on query invalidation.
 */
export function usePendingSyncCount() {
  const [counts, setCounts] = useState({ pending: 0, deadLetter: 0 });
  useEffect(() => {
    let active = true;
    const tick = async () => {
      const { getSyncStatusCounts } = await import('@/lib/db/pos-db');
      const c = await getSyncStatusCounts();
      if (active) setCounts(c);
    };
    void tick();
    const interval = setInterval(tick, 5000);
    return () => { active = false; clearInterval(interval); };
  }, []);
  return counts;
}
