/**
 * One cart makes one order.
 *
 * The till creates the order before it takes payment. When that payment is closed, declined or
 * falls short, the cart is still on screen and the order is still unpaid. The till keeps the order
 * here (saved with the Sale tab, so a reload keeps it too) and the next attempt charges the SAME
 * order. Before this it forgot the order and made another one on every retry.
 *
 * Pure rules, tested in node-tests/open-order.test.ts.
 */

/** The unpaid order already created for the cart on screen. */
export interface OpenOrder {
  /** Server order id, or the local id while `offline`. */
  orderId: string;
  orderNumber: string;
  /** Queued on this device and not synced yet. */
  offline?: boolean;
  /** The key the order was created under; a replacement order names it to the server. */
  clientReference: string;
  /** saleSignature() of the cart the order was created from. */
  signature: string;
}

/** The order as the server has it now. */
export interface OpenOrderState {
  /** The server status, or 'deleted' when the order no longer exists. */
  status: string;
  total: number;
  paid: number;
}

export type OpenOrderStep =
  | { action: 'create' }
  | { action: 'reuse' }
  | { action: 'replace' }
  | { action: 'collect_balance'; due: number }
  | { action: 'already_paid'; sameCart: boolean };

const CENT = 0.01;
const PAID = new Set(['completed', 'paid', 'closed']);
const GONE = new Set(['voided', 'cancelled', 'refunded', 'deleted']);
/** Sent with the order but not part of what is being sold. */
const NOT_THE_SALE = ['clientReference', 'replacesClientReference', 'approvalToken', 'approvalCode', 'ageVerified'];

const money = (n: number) => Math.round(n * 100) / 100;

/** Identifies what is being sold: two carts with the same signature are the same sale. */
export function saleSignature(sale: object): string {
  return JSON.stringify(Object.fromEntries(Object.entries(sale).filter(([key]) => !NOT_THE_SALE.includes(key))));
}

/** What an order still owes. */
export function balanceDue(order: { total_amount?: number; paid_total?: number }): number {
  return Math.max(0, money((order.total_amount ?? 0) - (order.paid_total ?? 0)));
}

/**
 * What to do when the cashier charges a cart that may already have an order.
 * `state` is null when the order could not be read (offline, weak network).
 */
export function nextStepForOpenOrder(
  open: OpenOrder | null,
  signature: string,
  state: OpenOrderState | null,
): OpenOrderStep {
  if (!open) return { action: 'create' };
  const sameCart = open.signature === signature;
  if (state) {
    if (GONE.has(state.status)) return { action: 'create' };
    // The customer approved the payment after the pay window was closed.
    if (PAID.has(state.status)) return { action: 'already_paid', sameCart };
    // Money is on this order, so it cannot be replaced even when the cart has changed.
    if (state.paid > CENT) {
      return { action: 'collect_balance', due: balanceDue({ total_amount: state.total, paid_total: state.paid }) };
    }
  }
  return { action: sameCart ? 'reuse' : 'replace' };
}

/** What a payment left unpaid, from the payment response. 0 when settled, or when an online payment
 *  is still to be confirmed, or when the server does not report it. */
export function shortfall(res: { is_cash?: boolean; order_status?: string; outstanding?: number } | undefined): number {
  if (!res?.is_cash || res.outstanding === undefined || PAID.has(res.order_status ?? '')) return 0;
  return res.outstanding > CENT ? money(res.outstanding) : 0;
}
