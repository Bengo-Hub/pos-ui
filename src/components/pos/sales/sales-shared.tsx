'use client';

import { X } from 'lucide-react';
import { Badge } from '@/components/ui/base';
import { PAYMENT_METHOD_LABELS, getPaymentMethodLabel } from '@bengo-hub/shared-ui-lib';
import { getActiveTimeZone } from '@/lib/user-timezone';
import { useNow } from '@/hooks/useNow';
import { formatElapsedClock } from '@/lib/time/elapsed';

/** Shared helpers/constants for the All-Sales / POS-Sales surfaces (list, filters, modals).
 *  `currency` defaults to KES for callers that haven't threaded the tenant's real currency
 *  through yet (see usePOSSettings()). */

export const money = (n: number, currency = 'KES') =>
  `${currency} ${Number(n ?? 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// True when an admin/manager backdated this sale — either at entry (the "Sale date" field on
// the POS terminal / Add Sale, pos.orders.manage) or afterward (Move Sale Date). Mirrors
// pos-api's orders.EffectiveOrderDate precedence exactly (business_date wins over created_at)
// so this list/modal never disagrees with the date-range filter or exported reports for the
// same order — see move-order-date-modal.tsx's identical `business_date ?? created_at` read.
export const isBackdatedOrder = (o: any): boolean => !!o?.business_date;

/** Sale statuses still in progress (pos-api orders.Status*): their age keeps counting. */
const UNFINISHED_SALE_STATUSES = new Set(['draft', 'open', 'pending_payment', 'awaiting_acceptance']);

/** How long an unfinished sale has been open, on the shared YYYY:MM:DD:HH:mm:ss clock. Finished
 *  sales show nothing: there is no close time to stop the clock at. */
export function SaleAge({ order }: { order: { status?: string; created_at?: string } }) {
  if (!order?.created_at || !UNFINISHED_SALE_STATUSES.has(order.status ?? '')) return null;
  return <LiveSaleAge since={order.created_at} />;
}

function LiveSaleAge({ since }: { since: string }) {
  const now = useNow(1000);
  return (
    <span className="block font-mono text-[10px] tabular-nums text-amber-600" title="Time since this sale was opened">
      {formatElapsedClock(since, now)}
    </span>
  );
}

/** The order's displayed "Date": the effective/reported day (business_date) when backdated —
 *  shown DATE ONLY since a backdate carries no real ring-up time — else the full created_at
 *  date+time as before. Pass includeTime=true to also format a normal order's time (the default,
 *  matching every existing "Date" column/field this replaces). */
export const orderDisplayDate = (o: any, includeTime = true): string => {
  if (o?.business_date) return new Date(o.business_date).toLocaleDateString('en-KE');
  if (!o?.created_at) return '—';
  return includeTime
    ? new Date(o.created_at).toLocaleString('en-KE', { timeZone: getActiveTimeZone() })
    : new Date(o.created_at).toLocaleDateString('en-KE', { timeZone: getActiveTimeZone() });
};

// Re-exported from shared-ui-lib — was previously a local dict (kept mtn_momo/airtel_money out
// of sync with treasury-ui's own copy until centralized). Provider-name traceability (e.g.
// "Bank Transfer (Equity Bank Uganda)") is available via getPaymentMethodLabel(method, providerName)
// for callers that have a gateway/provider name to show; prettyMethod below stays name-less for the
// simple list-column case.
export { PAYMENT_METHOD_LABELS };

// Manual tender labels kept here so they show before the shared-ui-lib pin carries them.
const MANUAL_TENDER_LABELS: Record<string, string> = {
  mtn_momo_manual: 'MTN MoMo (Code)',
  airtel_money_manual: 'Airtel Money (Code)',
  other_manual: 'Other',
};

export const prettyMethod = (m: string) => MANUAL_TENDER_LABELS[(m || '').toLowerCase()] ?? getPaymentMethodLabel(m);

/** prettyMethod for one payment: an Other payment shows the cashier's label, "Other (label)". */
export const prettyPaymentMethod = (m: string, label?: string | null) =>
  (m || '').toLowerCase() === 'other_manual' && label?.trim() ? `Other (${label.trim()})` : prettyMethod(m);

/** The reference to show for a payment: for an online payment the M-PESA receipt or gateway
 *  reference treasury confirmed (payment_data.payment_reference), never the internal intent id
 *  kept in external_reference; otherwise the reference keyed at the till (M-PESA code, bank ref). */
export const paymentReference = (p: {
  id?: string | number | null;
  external_reference?: string | null;
  payment_data?: { payment_reference?: string | null; settled_via?: string | null } | null;
}): string => {
  const confirmed = p.payment_data?.payment_reference?.trim();
  if (confirmed) return confirmed;
  // A gateway payment still waiting for (or recorded before) the confirmed reference: its
  // external_reference is the intent id, not something a person can look up.
  if (p.payment_data?.settled_via === 'treasury_gateway') return 'Online payment';
  return p.external_reference || (p.id ? String(p.id).slice(0, 10) : '—');
};

// The Payment Method filter options — the real `payment_data.method` values the POS terminal
// stamps (see terminal-actions.tenderMethodFor + payment-modal), NOT tender rows. The POS reuses one
// generic tender across every method, so tender.type can't drive this list. "Multiple" matches
// split-tender sales the list view labels the same way.
export const PAYMENT_METHOD_OPTIONS: { value: string; label: string }[] = [
  { value: 'cash', label: 'Cash' },
  { value: 'mpesa', label: 'M-Pesa' },
  { value: 'mpesa_manual', label: 'M-Pesa (Code)' },
  { value: 'mtn_momo_manual', label: 'MTN MoMo (Code)' },
  { value: 'airtel_money_manual', label: 'Airtel Money (Code)' },
  { value: 'other_manual', label: 'Other' },
  { value: 'card', label: 'Card' },
  { value: 'card_manual', label: 'Card / PDQ' },
  { value: 'wallet', label: 'Wallet' },
  { value: 'mtn_momo', label: 'MTN Mobile Money' },
  { value: 'airtel_money', label: 'Airtel Money' },
  { value: 'bank_transfer', label: 'Bank Transfer' },
  { value: 'cod', label: 'Cash on Delivery' },
  { value: 'on_account', label: 'On Account' },
  { value: 'room_charge', label: 'Room Charge' },
  { value: 'complimentary', label: 'Complimentary' },
];

export const PAYMENT_STATUSES = [
  { value: '', label: 'All' }, { value: 'paid', label: 'Paid' },
  // Owed: every completed sale with money still owed (due, partial and overdue together); the
  // dashboard's Sales due card opens All-Sales with this filter.
  { value: 'owed', label: 'Owed' },
  { value: 'due', label: 'Due' }, { value: 'partial', label: 'Partial' },
  { value: 'overdue', label: 'Overdue' }, { value: 'refunded', label: 'Refunded' },
  { value: 'voided', label: 'Voided' }, { value: 'cancelled', label: 'Cancelled' },
];

export const SHIPPING_STATUSES = [
  { value: '', label: 'All' }, { value: 'ordered', label: 'Ordered' }, { value: 'packed', label: 'Packed' },
  { value: 'shipped', label: 'Shipped' }, { value: 'delivered', label: 'Delivered' }, { value: 'cancelled', label: 'Cancelled' },
];

export const SOURCES = [
  { value: '', label: 'All' }, { value: 'pos_terminal', label: 'POS' },
  { value: 'back_office', label: 'Back Office (Add Sale)' },
  { value: 'import', label: 'Imported (migration)' },
];

export function payStatusBadge(s: string) {
  if (s === 'paid') return <Badge variant="success">Paid</Badge>;
  if (s === 'partial') return <Badge variant="warning">Partial</Badge>;
  if (s === 'overdue') return <Badge variant="error">Overdue</Badge>;
  if (s === 'refunded' || s === 'voided' || s === 'cancelled') return <Badge variant="error">{s}</Badge>;
  // "draft" is a not-yet-checked-out cart, not a real sale — showing it as "Due" made an
  // unfinished cart look like an outstanding invoice (the order-000278/boi-enterprises
  // confusion). It falls through to here because it isn't "due"/"partial"/"overdue"; give it its
  // own neutral label instead of the generic due-sale fallback below.
  if (s === 'draft') return <Badge variant="outline">Draft</Badge>;
  return <Badge variant="default">Due</Badge>;
}

export function ModalFrame({ title, onClose, children, wide }: {
  title: string; onClose: () => void; children: React.ReactNode; wide?: boolean;
}) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4" onClick={onClose}>
      <div
        className={`bg-card rounded-2xl border border-border shadow-2xl w-full ${wide ? 'max-w-3xl' : 'max-w-lg'} max-h-[88vh] flex flex-col overflow-hidden`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-5 py-4 border-b border-border">
          <h2 className="font-bold text-base">{title}</h2>
          <button onClick={onClose} className="h-8 w-8 rounded-lg flex items-center justify-center hover:bg-accent"><X className="h-4 w-4" /></button>
        </div>
        <div className="flex-1 overflow-y-auto p-5">{children}</div>
      </div>
    </div>
  );
}
