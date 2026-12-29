/**
 * Rules for the offline replay queues that need no IndexedDB or React, so node tests cover them
 * (C13 offline hardening). The sync worker and lib/db/pos-db.ts use these.
 */

interface PaymentKeyRow {
  local_id?: string;
  local_order_id?: string;
  server_order_id?: string;
  tender_method: string;
  amount: number;
  external_ref?: string;
  payment_label?: string;
}

/**
 * The Idempotency-Key a queued payment replays under. Every payment queued since C13 carries its
 * own uuid, so two split payments of the same amount on one order can never share a key. Rows
 * queued by older builds keep the key they were first sent with, so replaying one that already
 * landed still dedups on the server.
 */
export function paymentIdempotencyKey(p: PaymentKeyRow, orderId?: string): string {
  if (p.local_id) return `pay-${p.local_id}`;
  const order = p.local_order_id ?? orderId ?? p.server_order_id ?? '';
  return `pay-${order}-${p.tender_method}-${p.external_ref ?? p.amount}${p.payment_label ? `-${p.payment_label}` : ''}`;
}

/**
 * Whether the payment bundled on a queued order (pending_payment, written by older builds) should
 * be posted. When the same order also has its own queued payment, that one covers the money and
 * the bundled copy would post it a second time under a different key.
 */
export function shouldPostBundledPayment(
  order: { local_id: string; pending_payment?: unknown },
  queuedPayments: Array<{ local_order_id?: string; dead_letter?: boolean }>,
): boolean {
  if (!order.pending_payment) return false;
  return !queuedPayments.some((p) => p.local_order_id === order.local_id);
}

/**
 * Oversell report after the offline queue drains (C13 item 10): items whose refreshed stock is
 * below zero, worst first. Items that do not track stock (no stock_quantity) are left out.
 */
export function oversoldItems<T extends { sku: string; name: string; stock_quantity?: number }>(items: T[]): T[] {
  return items
    .filter((i) => typeof i.stock_quantity === 'number' && i.stock_quantity < 0)
    .sort((a, b) => (a.stock_quantity ?? 0) - (b.stock_quantity ?? 0));
}

/** How long synced rows stay on the device (Sync Monitor history, chit-to-bill mapping). */
export const SYNCED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** A synced row older than the retention window can be deleted; pending and dead rows never. */
export function isPrunable(
  row: { synced: boolean; dead_letter?: boolean; synced_at?: string; created_at?: string; closed_at?: string; opened_at?: string },
  now = Date.now(),
  retentionMs = SYNCED_RETENTION_MS,
): boolean {
  if (!row.synced || row.dead_letter) return false;
  const when = row.synced_at ?? row.created_at ?? row.closed_at ?? row.opened_at;
  if (!when) return false;
  const t = Date.parse(when);
  return Number.isFinite(t) && now - t > retentionMs;
}

/**
 * The value stored in a queue's indexed `pending` column: IndexedDB cannot index booleans, so
 * rows still waiting carry 1 and everything else 0, and the drain reads only `pending = 1`
 * instead of scanning the whole queue every ten seconds.
 */
export function pendingIndexValue(row: { synced: boolean; dead_letter?: boolean }): 0 | 1 {
  return !row.synced && !row.dead_letter ? 1 : 0;
}

/**
 * Lines added to a queued bill that the server's order does not have. When the first send of a
 * bill landed but its answer was lost, the replay returns the order as first sent, without the
 * items the waiter added to the bill since. Those lines carry metadata.client_line_id; the ones
 * missing from the answer are queued as an add-to-bill batch. pos-api skips a client_line_id it
 * already has, so an answer without lines is safe to treat as "none of them".
 */
export function linesMissingOnServer<T extends { metadata?: Record<string, unknown> }>(
  queued: T[],
  serverLines: Array<{ metadata?: Record<string, unknown> | null }>,
): T[] {
  const known = new Set(serverLines.map((l) => l.metadata?.client_line_id).filter(Boolean));
  return queued.filter((l) => l.metadata?.client_line_id && !known.has(l.metadata.client_line_id));
}

/**
 * Whether a rejected bill or add-to-bill batch is one pos-api refused only because its first send
 * had already landed (12 to 29 December 2026). The server now answers such a replay with the
 * stored order, so the row is sent once more; a second refusal stays rejected.
 */
export function shouldRequeueLandedReplay(
  row: { synced: boolean; dead_letter?: boolean; sync_error?: string; landed_replay_retried?: boolean },
): boolean {
  return !row.synced && !!row.dead_letter && !row.landed_replay_retried &&
    /different request body/i.test(row.sync_error ?? '');
}
