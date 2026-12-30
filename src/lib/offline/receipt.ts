/**
 * Local customer receipt for a sale rung up offline (C13 item 9). Pure, so node tests cover it.
 *
 * Offline the order has no server number and the receipt endpoint is unreachable, so the till
 * builds the receipt from the queued order and its queued payments. It is labelled with the
 * provisional "Offline XXXXXX" number (the Sync Monitor maps it to the real number later) and
 * carries no fiscal block: eTIMS signs the sale once it syncs, and a reprint then shows it.
 */

import { choiceLines } from '@/lib/pos/modifiers';

export interface OfflineReceiptOrder {
  local_id: string;
  outlet_id: string;
  currency: string;
  subtotal: number;
  tax_total: number;
  total_amount: number;
  discount_amount?: number;
  charges?: Record<string, number>;
  created_at: string;
  customer_name?: string;
  rung_up_by_name?: string;
  lines: Array<{
    sku: string;
    name: string;
    quantity: number;
    unit_price: number;
    total_price: number;
    metadata?: Record<string, unknown>;
  }>;
  pending_payment?: { tender_method: string; amount: number };
}

export interface OfflineReceiptPayment {
  tender_method: string;
  amount: number;
  amount_tendered?: number;
}

/** Tenders that leave the amount owed rather than paid. */
const OWED_TENDERS = new Set(['on_account', 'cod']);

const round2 = (n: number) => Math.round(n * 100) / 100;

export function offlineReceiptLabel(localId: string): string {
  return `Offline ${localId.slice(0, 6).toUpperCase()}`;
}

export function buildOfflineReceipt(order: OfflineReceiptOrder, payments: OfflineReceiptPayment[]) {
  const all: OfflineReceiptPayment[] = [...payments];
  if (order.pending_payment) all.unshift(order.pending_payment);
  const paid = round2(all.filter((p) => !OWED_TENDERS.has(p.tender_method)).reduce((s, p) => s + p.amount, 0));
  const cash = all.filter((p) => p.tender_method === 'cash');
  const tendered = round2(cash.reduce((s, p) => s + (p.amount_tendered ?? p.amount), 0));
  const cashApplied = round2(cash.reduce((s, p) => s + p.amount, 0));
  const methods = [...new Set(all.map((p) => p.tender_method))];
  const chargesTotal = Object.values(order.charges ?? {}).reduce((s, v) => s + (Number(v) || 0), 0);
  const label = offlineReceiptLabel(order.local_id);
  return {
    receipt_number: label,
    order_number: label,
    outlet_id: order.outlet_id,
    issued_at: order.created_at,
    lines: order.lines.map((l) => ({
      sku: l.sku, name: l.name, quantity: l.quantity, unit_price: l.unit_price, total_price: l.total_price,
      choices: choiceLines(l.metadata?.modifiers),
    })),
    subtotal: order.subtotal,
    tax_amount: order.tax_total,
    discount_amount: order.discount_amount ?? 0,
    ...(chargesTotal > 0 ? { charges_total: round2(chargesTotal), charges: order.charges } : {}),
    total_amount: order.total_amount,
    payment_method: methods.join(' + ') || 'unpaid',
    payment_date: order.created_at,
    amount_paid: paid,
    balance_due: round2(Math.max(0, order.total_amount - paid)),
    amount_tendered: cash.length > 0 ? tendered : paid,
    change_due: cash.length > 0 ? round2(Math.max(0, tendered - cashApplied)) : 0,
    bill_to: order.customer_name || undefined,
    bill_to_label: order.customer_name ? 'Customer' : undefined,
    served_by: order.rung_up_by_name,
    currency: order.currency,
    /** Marks the receipt as provisional; the preview shows that it syncs later. */
    offline: true as const,
  };
}
