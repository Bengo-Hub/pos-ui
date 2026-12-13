/**
 * Cashier limits and the approval ladder (C32), the till side. Pure, so node tests cover it.
 *
 * pos-api answers an action beyond the till's limit with a 422 carrying `limit_approval: true`
 * and the ladder route. The till raises an approval request; once it is approved (on the spot by
 * one-time code, PIN or staff card, or later from the approvals inbox), the cashier repeats the
 * action and the shared request layer sends the approved request id in X-Approval-Request-ID on
 * that one matching write. pos-api consumes it once, checking action and amount.
 */

export type LimitAction = 'discount' | 'price_override' | 'void' | 'return' | 'credit_sale' | 'drawer_open' | string;

export const LIMIT_ACTION_LABELS: Record<string, string> = {
  discount: 'Discount',
  price_override: 'Price override',
  void: 'Void',
  return: 'Return',
  credit_sale: 'Credit sale',
  drawer_open: 'Open drawer (no sale)',
  credit_above_limit: 'Credit above the customer limit',
  supplier_payment: 'Supplier payment',
  rule_change: 'Rule change',
};

/** The write each gated action is retried with. */
const ACTION_ROUTES: Record<string, RegExp> = {
  discount: /\/pos\/orders\/?$/,
  price_override: /\/pos\/orders\/?$/,
  void: /\/pos\/orders\/[^/]+\/void\/?$/,
  return: /\/pos\/returns\/?$/,
  credit_sale: /\/pos\/orders\/[^/]+\/payments\/intent\/?$/,
  drawer_open: /\/pos\/drawers\/[^/]+\/movements\/?$/,
};

export function actionMatchesRequest(action: string, method: string, url: string): boolean {
  if (method.toLowerCase() === 'get') return false;
  const re = ACTION_ROUTES[action];
  return !!re && re.test(url.split('?')[0]);
}

export interface LimitApprovalInfo {
  action: string;
  message: string;
  amount: number;
  percent: number;
  levels: string[];
  approvalsPerLevel: number;
  critical: boolean;
  outletId?: string;
  deviceId?: string;
}

/** The ladder route from a gated action's 422 body, or null for any other error. */
export function parseLimitApproval(body: unknown): LimitApprovalInfo | null {
  const b = body as Record<string, unknown> | undefined;
  if (!b || b.limit_approval !== true || typeof b.action !== 'string') return null;
  return {
    action: b.action,
    message: typeof b.error === 'string' ? b.error : 'Approval required',
    amount: Number(b.amount) || 0,
    percent: Number(b.percent) || 0,
    levels: Array.isArray(b.levels) ? b.levels.map(String) : [],
    approvalsPerLevel: Number(b.approvals_per_level) || 1,
    critical: b.critical === true,
    outletId: typeof b.outlet_id === 'string' && b.outlet_id ? b.outlet_id : undefined,
    deviceId: typeof b.device_id === 'string' && b.device_id ? b.device_id : undefined,
  };
}

/** How long an approved request waits for the cashier to repeat the action. */
export const APPROVED_REQUEST_TTL_MS = 30 * 60_000;

export function createApprovalStore(now: () => number = Date.now) {
  let current: { id: string; action: string; expiresAt: number } | null = null;
  return {
    set(id: string, action: string) {
      current = { id, action, expiresAt: now() + APPROVED_REQUEST_TTL_MS };
    },
    clear() {
      current = null;
    },
    /** The approved request id to send on this write, if it is the action's retry. */
    headerFor(method: string, url: string): string | undefined {
      if (!current) return undefined;
      if (now() > current.expiresAt) {
        current = null;
        return undefined;
      }
      return actionMatchesRequest(current.action, method, url) ? current.id : undefined;
    },
    /** The retry went through: the request is spent. */
    consumed(method: string, url: string) {
      if (current && actionMatchesRequest(current.action, method, url)) current = null;
    },
  };
}

/** The one store the api client reads. */
export const approvedRequests = createApprovalStore();
