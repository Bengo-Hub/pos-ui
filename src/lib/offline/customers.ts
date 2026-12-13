/**
 * Offline customer dataset (C13 item 8). Pure, so node tests cover it; useClients.ts keeps the
 * list in the IndexedDB kv cache.
 *
 * Every online customer search and credit lookup is remembered on the device. Offline the picker
 * searches that list, a new customer is kept locally (its name and phone travel on the sale and
 * pos-api links the CRM contact when it syncs), and a credit sale is checked against the cached
 * limit and balance and flagged for review, since the balance may have moved since it was cached.
 */

export interface CachedCustomer {
  id: string;
  customer_name: string;
  customer_phone: string;
  customer_email?: string;
  crm_contact_id?: string;
  /** Set on a customer added while offline; the sale carries the name and phone. */
  offline_created?: boolean;
  [k: string]: unknown;
}

export const MAX_CACHED_CUSTOMERS = 2000;

const digits = (s: string | undefined) => (s ?? '').replace(/\D/g, '');

/** Stable identity of a customer row: CRM contact, else account id, else phone. */
export function customerKey(c: CachedCustomer): string {
  if (c.crm_contact_id) return `crm:${c.crm_contact_id}`;
  if (c.id) return `id:${c.id}`;
  return `phone:${digits(c.customer_phone).slice(-9)}`;
}

/** Merge fresh rows over the cached list: newest first, one row per customer, bounded. */
export function mergeCustomers(existing: CachedCustomer[], incoming: CachedCustomer[]): CachedCustomer[] {
  const seen = new Set<string>();
  const out: CachedCustomer[] = [];
  for (const c of [...incoming, ...existing]) {
    const k = customerKey(c);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(c);
    if (out.length >= MAX_CACHED_CUSTOMERS) break;
  }
  return out;
}

/** Search the cached list the way the server does: substring on phone digits, name and email. */
export function searchCachedCustomers(
  list: CachedCustomer[],
  q: { phone?: string; name?: string; email?: string },
  limit = 20,
): CachedCustomer[] {
  const phone = digits(q.phone);
  const name = (q.name ?? '').trim().toLowerCase();
  const email = (q.email ?? '').trim().toLowerCase();
  if (!phone && !name && !email) return [];
  return list
    .filter((c) => {
      if (phone) {
        const p = digits(c.customer_phone);
        // 07xx… and +2547xx… name the same line: compare the last nine digits too.
        if (!p.includes(phone) && !(phone.length >= 9 && p.endsWith(phone.slice(-9)))) return false;
      }
      if (name && !c.customer_name?.toLowerCase().includes(name)) return false;
      if (email && !(c.customer_email ?? '').toLowerCase().includes(email)) return false;
      return true;
    })
    .slice(0, limit);
}

export interface CachedCredit {
  credit_limit?: string;
  outstanding_debit?: string;
  balance_due?: string;
  cached_at: string;
}

export interface OfflineCreditDecision {
  allowed: boolean;
  /** Offline credit is always reviewed once it syncs. */
  flagged: boolean;
  reason: string;
  limit?: number;
  balance?: number;
}

/** Check an offline credit sale against the customer's cached limit and balance. */
export function offlineCreditCheck(credit: CachedCredit | undefined, amount: number): OfflineCreditDecision {
  if (!credit) {
    return {
      allowed: false, flagged: true,
      reason: "This customer's credit has not been checked on this device yet. Take payment now or sell on credit once online.",
    };
  }
  const balance = Number(credit.outstanding_debit ?? credit.balance_due ?? 0) || 0;
  const limit = credit.credit_limit != null && credit.credit_limit !== '' ? Number(credit.credit_limit) : undefined;
  if (limit != null && Number.isFinite(limit) && limit > 0 && balance + amount > limit + 0.005) {
    return {
      allowed: false, flagged: true, limit, balance,
      reason: `Over the credit limit: owes ${balance.toFixed(2)}, limit ${limit.toFixed(2)} (as of ${credit.cached_at}).`,
    };
  }
  return {
    allowed: true, flagged: true, limit, balance,
    reason: `Checked offline against the balance cached ${credit.cached_at}; review once synced.`,
  };
}
