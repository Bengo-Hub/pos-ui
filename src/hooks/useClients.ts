'use client';

import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { clientsApi, type LoyaltyAccount } from '@/lib/api/clients';
import { apiClient } from '@/lib/api/client';
import { getKV, kvKey, setKV } from '@/lib/db/kv-cache';
import { isEffectivelyOnline, isNetworkShapedError } from '@/lib/connectivity';
import {
  mergeCustomers,
  searchCachedCustomers,
  type CachedCredit,
  type CachedCustomer,
} from '@/lib/offline/customers';
import { useTenantId } from '@/hooks/useTenantId';

// NOTE: the Clients DIRECTORY lives in treasury-ui (/customers — the central customers page
// with balances, credit terms and account filters); the POS nav links out to it. These hooks
// only serve in-terminal flows: the checkout customer picker and the credit-sale hint.

function useTenantID() {
  return useTenantId() ?? '';
}

const CUSTOMERS_DATASET = 'customers';
const creditDataset = (key: string) => `customer-credit-${key}`;
/** Phones are cached by their last nine digits, so 07xx… and +2547xx… find the same row. */
const phoneKey = (phone: string) => `phone-${phone.replace(/\D/g, '').slice(-9)}`;

/** The cached credit of the customer attached to a sale, looked up by phone (C13 item 8). */
export async function getCachedCreditByPhone(tenantID: string, phone: string): Promise<CachedCredit | undefined> {
  const digits = phone.replace(/\D/g, '');
  if (!tenantID || digits.length < 9) return undefined;
  return getCachedCredit(tenantID, phoneKey(phone));
}

async function rememberCustomers(tenantID: string, rows: LoyaltyAccount[]): Promise<void> {
  try {
    const k = kvKey(CUSTOMERS_DATASET, tenantID);
    const existing = (await getKV<CachedCustomer[]>(k)) ?? [];
    await setKV(k, tenantID, mergeCustomers(existing, rows as unknown as CachedCustomer[]));
  } catch {
    // The device cache is a convenience; a failed write never blocks the picker.
  }
}

/** Customers remembered on this device, for the offline picker. */
export async function getCachedCustomers(tenantID: string): Promise<CachedCustomer[]> {
  return (await getKV<CachedCustomer[]>(kvKey(CUSTOMERS_DATASET, tenantID))) ?? [];
}

/** Keep a customer captured offline on the device; the sale carries the name and phone and
 *  pos-api links the CRM contact once it syncs. */
export async function rememberOfflineCustomer(
  tenantID: string,
  c: { customer_name: string; customer_phone: string; customer_email?: string },
): Promise<CachedCustomer> {
  const row: CachedCustomer = { id: '', ...c, offline_created: true };
  const k = kvKey(CUSTOMERS_DATASET, tenantID);
  const existing = (await getKV<CachedCustomer[]>(k)) ?? [];
  await setKV(k, tenantID, mergeCustomers(existing, [row]));
  return row;
}

/** The credit figures last seen on this device for a customer (crm id or phone). */
export async function getCachedCredit(tenantID: string, key: string): Promise<CachedCredit | undefined> {
  if (!key) return undefined;
  return getKV<CachedCredit>(kvKey(creditDataset(key), tenantID));
}

export function useClientSearch(phone?: string, name?: string, email?: string) {
  const tenantID = useTenantID();
  return useQuery({
    queryKey: ['pos-clients', tenantID, phone, name, email],
    queryFn: async ({ signal }) => {
      const offlineSearch = async () => {
        const accounts = searchCachedCustomers(await getCachedCustomers(tenantID), { phone, name, email });
        return { accounts: accounts as unknown as LoyaltyAccount[], total: accounts.length, offline: true };
      };
      if (!isEffectivelyOnline()) return offlineSearch();
      try {
        const res = await clientsApi.searchAccounts(tenantID, phone || undefined, name || undefined, email || undefined, signal);
        void rememberCustomers(tenantID, res.accounts);
        return { ...res, offline: false };
      } catch (err) {
        if (isNetworkShapedError(err)) return offlineSearch();
        throw err;
      }
    },
    enabled: !!tenantID && !!(phone || name || email),
    staleTime: 30_000,
  });
}

export function useCreateLoyaltyAccount() {
  const tenantID = useTenantID();
  const qc = useQueryClient();
  return useMutation({
    // Offline the customer is kept on the device (C13 item 8): the sale carries the name and phone
    // and pos-api links the CRM contact when it syncs. The empty id marks it as not yet created.
    // birthday ("DD/MM" or "DD/MM/YYYY") is optional and stored only in the CRM.
    mutationFn: async (data: { customer_name: string; customer_phone: string; customer_email?: string; program_id?: string; birthday?: string; terms_accepted?: boolean }) => {
      const keepLocal = async () => {
        await rememberOfflineCustomer(tenantID, data);
        return { id: '', offline: true } as { id?: string; offline?: boolean };
      };
      if (!isEffectivelyOnline()) return keepLocal();
      try {
        return await apiClient.post<{ id?: string; offline?: boolean }>(`/api/v1/${tenantID}/pos/loyalty/accounts`, data);
      } catch (err) {
        if (isNetworkShapedError(err)) return keepLocal();
        throw err;
      }
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ['pos-clients', tenantID] }),
  });
}

/** Customer AR credit info (treasury via pos-api proxy): balance due + credit limit/period +
 *  the full account-balance picture (debit/credit/opening). Credit terms are EDITED centrally
 *  on the treasury Customers page, not in POS. */
export interface ClientCredit {
  crm_contact_id?: string;
  customer_name?: string;
  balance_due: string;
  credit_limit?: string;
  credit_period_days?: number;
  currency: string;
  /** AR balance carried in at onboarding (undefined = never set). */
  opening_balance?: string;
  /** Money the BUSINESS owes the CUSTOMER (store credit — e.g. from a return), drawable via the
   *  "Apply Credit" tender. Always >= 0; independent of balance_due. */
  store_credit_balance?: string;
  /** Money the CUSTOMER owes the BUSINESS — max(0, balance_due). */
  outstanding_debit?: string;
  overdue_amount?: string;
}

export function useClientCredit(accountID?: string) {
  const tenantID = useTenantID();
  return useQuery({
    queryKey: ['pos-client-credit', tenantID, accountID],
    queryFn: () => apiClient.get<ClientCredit>(`/api/v1/${tenantID}/pos/clients/${accountID}/credit`),
    enabled: !!tenantID && !!accountID,
    staleTime: 30_000,
  });
}

/**
 * Identifier-based variant of useClientCredit — no POS LoyaltyAccount required. Most attached
 * customers have no loyalty account yet (the common CRM-merge search result), but treasury's AR
 * balance is keyed by crm_contact_id/phone regardless of loyalty membership, so this is what shows
 * a real balance for them. crmContactId wins when both are given. Query key shares the
 * 'pos-client-credit' prefix so a single invalidateQueries({queryKey:['pos-client-credit', tid]})
 * (e.g. after a return completes) covers both this and the account-id form.
 */
export function useClientCreditByIdentifier(crmContactId?: string, phone?: string) {
  const tenantID = useTenantID();
  const key = crmContactId || phone || '';
  return useQuery({
    queryKey: ['pos-client-credit', tenantID, 'by-identifier', key],
    queryFn: async (): Promise<ClientCredit & { offline_cached_at?: string }> => {
      const fromCache = async () => {
        const c = (await getCachedCredit(tenantID, key)) ?? (phone ? await getCachedCreditByPhone(tenantID, phone) : undefined);
        if (!c) throw new Error('Credit not available offline for this customer');
        return { balance_due: c.balance_due ?? '0', currency: '', ...c, offline_cached_at: c.cached_at };
      };
      if (!isEffectivelyOnline()) return fromCache();
      try {
        const credit = await apiClient.get<ClientCredit>(`/api/v1/${tenantID}/pos/clients/credit`, {
          ...(crmContactId ? { crm_contact_id: crmContactId } : {}),
          ...(!crmContactId && phone ? { phone } : {}),
        });
        // Stored under the CRM id and the phone, so the till finds it by either one offline.
        const row = { ...credit, cached_at: new Date().toISOString() };
        for (const k of new Set([key, phone ? phoneKey(phone) : ''])) {
          if (k) void setKV(kvKey(creditDataset(k), tenantID), tenantID, row).catch(() => {});
        }
        return credit;
      } catch (err) {
        if (isNetworkShapedError(err)) return fromCache();
        throw err;
      }
    },
    enabled: !!tenantID && !!key,
    staleTime: 30_000,
  });
}
