'use client';

import { apiClient } from '@/lib/api/client';
import { useAuthStore } from '@/store/auth';
import { useTenantId } from '@/hooks/useTenantId';
import { useParams } from 'next/navigation';
import { keepPreviousData, useQuery, useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useRef } from 'react';
import {
  cacheCatalogItems,
  getCachedCatalog,
  replaceCachedCatalog,
  saveDraftOrder,
  decrementCachedStock,
  saveDraftDrawerSession,
  saveDraftDrawerClose,
  type OfflineCatalogItem,
  type OfflineOrderLine,
} from '@/lib/db/pos-db';
import { useEffectiveOnline } from '@/lib/connectivity';
import { catalogVersion, markCatalogSaved, savedCatalog, savedRecently } from '@/lib/pos/catalog-saved';
import { deviceSnapshot } from '@/lib/device-identity';
import { invalidateRoomFolio } from '@/hooks/useHotel';
import { v4 as uuidv4 } from 'uuid';

// Get tenant ID from auth store
function useTenantID() {
  return useTenantId() ?? '';
}

// Slug stamped on offline records. It follows the page tenant so it matches the record's
// tenant_id; no pos-api path is built from it.
function useTenantSlug() {
  const own = useAuthStore((s) => s.user?.tenant_slug ?? s.user?.tenant_id ?? '');
  const pageSlug = (useParams()?.orgSlug as string) || '';
  return pageSlug || own;
}

function useOutletID() {
  return useAuthStore((s) => (s.user as (typeof s.user & { outlet_id?: string }) | null)?.outlet_id ?? '');
}

/**
 * The outlet whose context every API call actually carries (apiClient X-Outlet-ID):
 * an HQ drill-down override first, else the session's active outlet, else the login
 * outlet claim. Cache keys for OUTLET-SCOPED data (the catalog) must use this so a
 * different outlet never reads another outlet's cached rows.
 */
export function useEffectiveOutletID() {
  return useAuthStore(
    (s) => s.selectedOutletId ?? s.outlet?.id ?? (s.user as (typeof s.user & { outlet_id?: string }) | null)?.outlet_id ?? '',
  );
}

/** Idempotency-Key header so the backend dedups a replayed/lost-response request. */
function idemHeaders(key: string) {
  return { headers: { 'Idempotency-Key': key } };
}

function basePath(tenantID: string) {
  return `/api/v1/${tenantID}/pos`;
}

export interface PricingTier {
  code: string;
  name: string;
  is_default: boolean;
  sort_order: number;
}

/** The tenant's active pricing tiers (Retail, Wholesale, custom e.g. Loyal Clients) from inventory,
 *  proxied by pos-api — drives the POS price-profile selector. */
export function usePricingTiers() {
  const tenantID = useTenantID();
  return useQuery({
    queryKey: ['pos-pricing-tiers', tenantID],
    queryFn: () => apiClient.get<{ data: PricingTier[] }>(`${basePath(tenantID)}/catalog/pricing/tiers`),
    enabled: !!tenantID,
    staleTime: 300_000,
  });
}

/** A treasury tax code (the platform source of truth for tax rates), proxied by pos-api. The POS
 *  applies each item's enriched rate at checkout; Settings → Tax lets the tenant pick one of these
 *  as the outlet's default/fallback code for items with no tax code of their own. */
export interface TaxCode {
  id: string;
  code: string;
  name: string;
  rate: number;
  tax_type?: string;
  kra_code?: string;
  is_default?: boolean;
}

/** The tenant's tax codes/rates from treasury (the source of truth), proxied by pos-api.
 *  Degrades to an empty list when treasury is unreachable or none are configured. */
export function useTaxCodes() {
  const tenantID = useTenantID();
  return useQuery({
    queryKey: ['pos-tax-codes', tenantID],
    queryFn: () =>
      apiClient.get<{ tax_codes?: TaxCode[]; total?: number }>(`${basePath(tenantID)}/tax-codes`),
    enabled: !!tenantID,
    staleTime: 5 * 60_000,
    select: (res) => res.tax_codes ?? [],
  });
}

// ─── Expenses ─────────────────────────────────────────────────────────────────

export interface ExpenseCategory {
  id: string;
  code?: string;
  name: string;
  is_active?: boolean;
}

export interface ExpenseAccount {
  id: string;
  account_type: string; // bank | mobile_money | cash | gateway
  account_name: string;
  bank_name?: string;
  account_number?: string;
  balance?: string; // treasury serializes the decimal as a quoted string
  currency?: string;
  is_active?: boolean;
}

/** Expense categories (from treasury, proxied by pos-api) for the Add-Expense form dropdown.
 *  Degrades to an empty list when none are configured. */
export function useExpenseCategories() {
  const tenantID = useTenantID();
  return useQuery({
    queryKey: ['pos-expense-categories', tenantID],
    queryFn: () =>
      apiClient.get<{ categories?: ExpenseCategory[]; total?: number }>(
        `${basePath(tenantID)}/expenses/categories`,
      ),
    enabled: !!tenantID,
    staleTime: 5 * 60_000,
    select: (res) => res.categories ?? [],
  });
}

/** Real bank/mobile-money/cash accounts (treasury's bank_accounts table, proxied by pos-api) for
 *  the Add-Expense "Payment Account" dropdown. Degrades to an empty list when none are configured.
 *
 * Previously proxied treasury's chart of accounts instead (filtered to asset-type) — a picked id
 * was a ChartOfAccount id, but treasury's settlement primitive (ledger.ResolveCashCode /
 * FindFinancialAccountLedgerCode) resolves an explicit paid_from_account_id as a REAL financial
 * account id, so a cashier's selection here was silently ignored in favor of a fallback account.
 * Fixed at the source (pos-api's ListExpenseAccounts now proxies /bank-accounts, not /accounts) —
 * every row here is already a real, ledger-linked account, so no type filter is needed (unlike
 * the old chart-of-accounts list, which mixed revenue/expense/liability/equity in one response). */
export function useExpenseAccounts() {
  const tenantID = useTenantID();
  return useQuery({
    queryKey: ['pos-expense-accounts', tenantID],
    queryFn: () =>
      apiClient.get<{ bank_accounts?: ExpenseAccount[]; total?: number }>(
        `${basePath(tenantID)}/expenses/accounts`,
      ),
    enabled: !!tenantID,
    staleTime: 5 * 60_000,
    select: (res) => (res.bank_accounts ?? []).filter((a) => a.is_active !== false),
  });
}

/** Creates a real, ledger-linked account (bank/mobile_money/cash) inline — backs the Add-Expense
 *  form's "+ Create account" action (shared-ui-lib's AccountForm). Invalidates the accounts list
 *  on success so the new account appears in the "Payment Account" dropdown immediately. */
export function useCreateExpenseAccount() {
  const tenantID = useTenantID();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (data: {
      account_type: string;
      account_name: string;
      bank_name?: string;
      account_number?: string;
      bank_branch?: string;
      branch_code?: string;
      currency?: string;
      opening_balance?: number;
    }) => apiClient.post<{ id: string; account_name: string; ledger_account_id?: string }>(
      `${basePath(tenantID)}/expenses/accounts`,
      data,
    ),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['pos-expense-accounts', tenantID] });
    },
  });
}

export interface ExpenseSupplier {
  id: string;
  name: string;
  code?: string;
}

/** Supplier/vendor search-select (from inventory-api, proxied by pos-api) for the Add-Expense
 *  "Expense for" field. `search` is a free-text filter forwarded server-side; degrades to an
 *  empty list (never blocks the field — it always allows free-typing a name too). */
export function useExpenseSuppliers(search?: string) {
  const tenantID = useTenantID();
  return useQuery({
    queryKey: ['pos-expense-suppliers', tenantID, search ?? ''],
    queryFn: ({ signal }) =>
      apiClient.get<{ data?: ExpenseSupplier[]; total?: number }>(
        `${basePath(tenantID)}/expenses/suppliers`,
        search ? { search } : undefined,
        { signal },
      ),
    enabled: !!tenantID,
    staleTime: 60_000,
    select: (res) => res.data ?? [],
  });
}

/** Live "next number" preview from treasury's document-sequence service, for the Add-Expense
 *  form's "Reference No" placeholder. Display-only — never sent as the actual reference_no. */
export function useExpenseNumberPreview() {
  const tenantID = useTenantID();
  return useQuery({
    queryKey: ['pos-expense-next-number', tenantID],
    queryFn: () =>
      apiClient.get<{ next_number?: string }>(`${basePath(tenantID)}/expenses/next-number`),
    enabled: !!tenantID,
    staleTime: 30_000,
    select: (res) => res.next_number ?? '',
  });
}

export interface AddExpenseInput {
  description: string; // "Expense note"
  amount: number; // "Total amount"
  category_id?: string;
  reference_no?: string;
  expense_date?: string; // YYYY-MM-DD
  // account_id is the GL expense-classification leaf — not sent by this form (treasury
  // auto-resolves it from category_id). NOT the payment source.
  account_id?: string;
  // paid_from_account_id is the "Payment Account" field — a real bank_accounts id, required for
  // this create-and-settle flow (the register expense is entered with the money already gone).
  paid_from_account_id?: string;
  vendor_id?: string;
  cost_center_id?: string;
  tax_amount?: number;
  tax_rate?: number;
  currency?: string;
  payment_method?: string;
  paid_on?: string;
  payment_note?: string;
  payment_amount?: number;
  expense_for?: string; // free-text label when no vendor selected
}

// useAddExpense records an expense entered at the register straight to treasury
// (via pos-api POST /pos/expenses → treasury S2S). No money moves through the till.
export function useAddExpense() {
  const tenantID = useTenantID();
  return useMutation({
    mutationFn: (data: AddExpenseInput) =>
      apiClient.post(`${basePath(tenantID)}/expenses`, data),
  });
}

// ─── M-Pesa C2B (paybill / till reconciliation) ───────────────────────────────

export interface C2BPayment {
  id: string;
  trans_id: string;
  amount: number | string; // treasury serializes the decimal as a quoted string
  business_shortcode: string;
  bill_ref_number?: string;
  msisdn?: string;
  payer_name?: string;
  /** Daraja TransTime, raw "yyyymmddHHMMSS" — format with formatTransTime() before display. */
  trans_time?: string;
  status: string;
}

// useListC2BPayments queries unreconciled M-Pesa C2B (paybill/Buy-Goods till) inbox payments from
// treasury (via pos-api), optionally narrowed to a target amount, so the cashier can match one to
// the open sale. Polls while enabled so a payment that lands mid-checkout appears automatically.
export function useListC2BPayments(amount?: number, enabled = true) {
  const tenantID = useTenantID();
  return useQuery({
    queryKey: ['pos-c2b', tenantID, amount],
    queryFn: () => {
      const qs = new URLSearchParams({ status: 'unreconciled' });
      if (amount && amount > 0) qs.set('amount', String(amount));
      return apiClient.get<{ candidates: C2BPayment[]; count: number }>(
        `${basePath(tenantID)}/c2b/payments?${qs.toString()}`
      );
    },
    enabled: enabled && !!tenantID,
    refetchInterval: enabled ? 4000 : false,
  });
}

// useClaimC2BPayment binds a C2B payment to a POS order AND settles the order (pos-api records a
// completed payment of `amount` referencing the M-Pesa TransID).
export function useClaimC2BPayment() {
  const tenantID = useTenantID();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ transID, posOrderId, amount, tenderId }: { transID: string; posOrderId: string; amount: number; tenderId?: string }) =>
      apiClient.post(`${basePath(tenantID)}/c2b/payments/${transID}/claim`, {
        pos_order_id: posOrderId,
        amount,
        tender_id: tenderId,
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['pos-c2b'] }),
  });
}

// useSimulateC2BPayment triggers treasury-api's SANDBOX-ONLY C2B simulation (Safaricom's own
// "Simulate C2B Payment" API) so the C2B matcher can be tested end-to-end without a real phone —
// callers should gate this to the demo tenant (useSubscription().isDemo), matching how it's shown
// in the terminal; treasury-api independently hard-blocks it against a production credential.
export function useSimulateC2BPayment() {
  const tenantID = useTenantID();
  return useMutation({
    mutationFn: ({ amount, billRefNumber }: { amount: number; billRefNumber?: string }) =>
      apiClient.post(`${basePath(tenantID)}/c2b/simulate`, {
        amount,
        bill_ref_number: billRefNumber,
      }),
  });
}

// ─── Catalog Items ──────────────────────────────────────────────────────────

export interface CatalogItem {
  id: string;
  sku: string;
  name: string;
  description?: string;
  category: string;
  item_type?: string;
  duration_minutes?: number;
  tax_status?: string;
  status?: string;
  is_available?: boolean;
  is_featured?: boolean;
  /** Free-of-charge accompaniment (price forced 0 by pos-api; receipt shows Free). */
  is_complimentary?: boolean;
  /** Inventory Item.non_billable — never charged at the till even if a price exists. */
  non_billable?: boolean;
  display_order?: number;
  image_url?: string;
  barcode?: string;
  price?: number;
  /** Raw inventory-api price and POS-DB manual override, before the price merge — used by the
   *  sync-monitor price-reconcile tab to show all three sources side by side. */
  inventory_price?: number;
  pos_override_price?: number;
  // Tax — enriched by inventory-api from treasury-api (the source of truth). The POS terminal
  // applies THESE per-item values at checkout instead of a flat outlet rate.
  tax_code_id?: string;
  tax_inclusive?: boolean;
  tax_rate?: number;   // VAT % applied to this item (resolved from treasury)
  net_price?: number;  // selling price excluding tax
  tax_amount?: number; // tax portion of the selling price
  /** Manager-only supplier cost — pos-api serialises it only to callers with pos.catalog.view_cost
   *  / pos.orders.manage. Drives the cart Cost + Margin columns. */
  cost_price?: number;
  /** Selling-price guardrails (inventory Item.min/max_selling_price) — echoed to the order line
   *  as metadata.min_price/max_price so pos-api's band gate can require manager approval for a
   *  line priced outside them (managers bypass it entirely). Never enforced client-side. */
  min_selling_price?: number;
  max_selling_price?: number;
  requires_age_verification?: boolean;
  track_serial_numbers?: boolean;
  requires_prescription?: boolean;
  is_controlled_substance?: boolean;
  minimum_age?: number;
  is_returnable?: boolean;
  outlet_id?: string;
  /** On-hand stock projected from inventory (pos-api catalogItemDTO.stock_quantity). Drives the
   *  In-Stock cart column + the oversell guard; undefined = not stock-tracked. */
  stock_quantity?: number;
  /** For a loose item sold from a pack (inventory break_bulk, auto-open on): its own stock plus
   *  what the sealed packs open into. A sale opens packs by itself, so this is what can be sold. */
  stock_with_packs?: number;
  /** Stock unit abbreviation (e.g. "ml", "kg", "pc") synced from inventory. Drives whether the
   *  cart quantity input accepts a decimal (continuous units like ml/l/g/kg) or stays
   *  whole-number-only (discretely counted items) — see lib/pos/units.ts isFractionalUnit(). */
  unit?: string;
  metadata?: Record<string, any>;
  /** Explicit per-item KDS routing pin (POSCatalogOverride.kds_station_id via the "Assign KDS
   *  Station" admin panel) — wins over category_filter/hot-beverage matching. Empty when unset. */
  kds_station_id?: string;
}

export interface PaginatedResponse<T> {
  data: T[];
  total: number;
  limit: number;
  page: number;
}

/** Map rich catalog DTOs to the lean OfflineCatalogItem rows pos-db stores, stamped with the
 *  outlet they were fetched for (the pos-api catalog is outlet-scoped). */
export function toOfflineCatalogRows(tenantID: string, outletID: string, items: CatalogItem[]): OfflineCatalogItem[] {
  const now = new Date().toISOString();
  return items.map((i) => ({
    id: i.id,
    tenant_id: tenantID,
    outlet_id: outletID || undefined,
    sku: i.sku,
    name: i.name,
    category: i.category ?? '',
    unit_price: i.price ?? i.net_price ?? 0,
    tax_status: i.tax_status ?? 'taxable',
    status: i.status ?? 'active',
    image_url: i.image_url,
    barcode: i.barcode,
    metadata: i.metadata,
    // Preserve per-item tax + manager cost through the cache so the offline/seed terminal
    // computes identical VAT and shows cost/margin (see OfflineCatalogItem doc).
    tax_rate: i.tax_rate,
    tax_inclusive: i.tax_inclusive,
    net_price: i.net_price,
    tax_amount: i.tax_amount,
    tax_code_id: i.tax_code_id,
    cost_price: i.cost_price,
    non_billable: i.non_billable,
    stock_quantity: i.stock_quantity,
    unit: i.unit,
    kds_station_id: i.kds_station_id,
    is_available: i.is_available,
    cached_at: now,
  }));
}

/** Write fetched catalog rows through to the IndexedDB offline cache (best-effort,
 *  non-blocking) so the terminal keeps working — and reopens instantly — offline. */
export function cacheCatalogPage(tenantID: string, outletID: string, items: CatalogItem[] | undefined): void {
  if (!tenantID || !items?.length) return;
  void cacheCatalogItems(toOfflineCatalogRows(tenantID, outletID, items)).catch(() => { /* offline cache is best-effort */ });
}

export function useMenuItems(filters?: {
  category?: string;
  search?: string;
  itemType?: string;
  page?: number;
  limit?: number;
  /** Gate the server fetch (e.g. skip it entirely once the cached full catalog can answer). */
  enabled?: boolean;
}) {
  const tenantID = useTenantID();
  const outletID = useEffectiveOutletID();
  const page = filters?.page ?? 1;
  const limit = filters?.limit ?? 50;
  return useQuery({
    // outletID keys the cache because the server list is outlet-scoped (use-case filtered).
    queryKey: ['pos-catalog-items', tenantID, outletID, filters?.category, filters?.search, filters?.itemType, page, limit],
    queryFn: async ({ signal }) => {
      const res = await apiClient.get<PaginatedResponse<CatalogItem>>(`${basePath(tenantID)}/catalog/items`, {
        category: filters?.category,
        search: filters?.search,
        item_type: filters?.itemType,
        page,
        limit,
      }, { signal });
      // Keep the offline catalog cache fresh as the cashier browses (prices/availability).
      cacheCatalogPage(tenantID, outletID, res?.data);
      return res;
    },
    enabled: !!tenantID && (filters?.enabled ?? true),
    staleTime: 5 * 60_000,
    placeholderData: (prev) => prev,
  });
}

/** Cold-start server search fallback — the same request `useMenuItems` fires, factored out as a
 *  plain async function for callers that can't use a hook (e.g. SearchAddTable's `onSearch`,
 *  which is invoked from a debounced effect, not render). Used only until the offline full
 *  catalog (useFullCatalog) is ready; once it is, callers filter that client-side instead. */
export async function searchMenuItems(
  tenantID: string,
  outletID: string,
  search: string,
  limit = 25,
  signal?: AbortSignal,
): Promise<CatalogItem[]> {
  if (!tenantID || !search.trim()) return [];
  const res = await apiClient.get<PaginatedResponse<CatalogItem>>(`${basePath(tenantID)}/catalog/items`, { search, limit }, { signal });
  cacheCatalogPage(tenantID, outletID, res?.data);
  return res?.data ?? [];
}

/** Map a lean offline-cache row back to the rich catalog DTO the terminal renders. */
export function offlineToCatalogItem(c: OfflineCatalogItem): CatalogItem {
  return {
    id: c.id,
    sku: c.sku,
    name: c.name,
    category: c.category,
    price: c.unit_price,
    tax_status: c.tax_status,
    status: c.status,
    image_url: c.image_url,
    barcode: c.barcode,
    metadata: c.metadata,
    // Restore per-item tax + manager cost so the terminal's cart tax/cost/margin match online.
    tax_rate: c.tax_rate,
    tax_inclusive: c.tax_inclusive,
    net_price: c.net_price,
    tax_amount: c.tax_amount,
    tax_code_id: c.tax_code_id,
    cost_price: c.cost_price,
    non_billable: c.non_billable,
    stock_quantity: c.stock_quantity,
    is_available: c.is_available,
    unit: c.unit,
    kds_station_id: c.kds_station_id,
  };
}

/** Pull the ENTIRE catalog (loop every page) so client-side filter/search/pagination
 *  operate on the complete set — never a single page. Capped to avoid a runaway loop.
 *
 *  Progressive: `onPage` fires with the accumulated set after EVERY page so callers can
 *  paint the grid as items sync instead of blanking until the last page lands (a 3.8k-item
 *  retail catalog is ~8 pages — waiting for all of them read as "the system is slow").
 *  Resilient: a mid-sweep failure returns what was already fetched (marked partial) rather
 *  than throwing the whole set away — the background revalidate/version poll completes it. */
async function fetchAllCatalogItems(
  tenantID: string,
  opts?: { timeout?: number; onPage?: (accumulated: CatalogItem[]) => void },
): Promise<{ items: CatalogItem[]; partial: boolean }> {
  // 500 = pos-api's ListCatalogItems max — fewer round trips matter for big retail
  // catalogs (boi: 3.8k items → 8 pages instead of 20).
  const limit = 500;
  const all: CatalogItem[] = [];
  for (let page = 1; page <= 100; page++) {
    let res: PaginatedResponse<CatalogItem> | undefined;
    try {
      res = await apiClient.get<PaginatedResponse<CatalogItem>>(
        `${basePath(tenantID)}/catalog/items`,
        { page, limit },
        { suppressErrorToast: true, timeout: opts?.timeout },
      );
    } catch (err) {
      if (all.length === 0) throw err; // nothing usable — let the caller handle the failure
      return { items: all, partial: true };
    }
    const batch = res?.data ?? [];
    all.push(...batch);
    if (batch.length > 0) opts?.onPage?.([...all]);
    const total = res?.total ?? all.length;
    if (batch.length < limit || all.length >= total) break;
  }
  return { items: all, partial: false };
}

export const FULL_CATALOG_QUERY_KEY = 'pos-catalog-full';
export const CATALOG_VERSION_QUERY_KEY = 'pos-catalog-version';

/** How long after a sale the till asks for the new stock: inventory books the sale in the background. */
const STOCK_SETTLE_MS = 4_000;
let versionCheckTimer: ReturnType<typeof setTimeout> | undefined;

// Every mutation that consumes or restocks inventory (creating a sale, recording its payment,
// voiding/deleting a sale, or Edit Sale reducing/increasing a line) must invalidate BOTH catalog
// caches — the paginated ['pos-catalog-items'] list AND FULL_CATALOG_QUERY_KEY (the terminal's
// full in-memory catalog) — or the product grid's displayed stock_quantity silently goes stale
// for up to the 5-minute staleTime. Found live 2026-08-05: none of useCreateOrder,
// useRecordPayment, useVoidOrder, useVoidOrderLine, or useDeleteSale did this, so a sold item's
// on-screen stock never visibly moved until an unrelated remount/staleTime lapse happened to
// refetch it. Centralized here instead of duplicating the same calls at each of those call sites.
//
// The full catalog is only re-read from this device here (an offline sale has already lowered its
// stock there). Loading it from the server now would come too early, since inventory books the sale
// a moment later, so the version check does it once the new stock is known.
function invalidateCatalogCaches(qc: QueryClient) {
  qc.invalidateQueries({ queryKey: ['pos-catalog-items'] });
  qc.invalidateQueries({ queryKey: [FULL_CATALOG_QUERY_KEY] });
  if (versionCheckTimer) clearTimeout(versionCheckTimer);
  versionCheckTimer = setTimeout(() => qc.invalidateQueries({ queryKey: [CATALOG_VERSION_QUERY_KEY] }), STOCK_SETTLE_MS);
}

const catalogKey = (tenantID: string, outletID: string) => `${tenantID}:${outletID}`;

/** The server's catalog version for the signed-in user (see lib/pos/catalog-saved). */
async function fetchCatalogVersion(tenantID: string): Promise<string> {
  const userID = useAuthStore.getState().user?.id ?? '';
  const res = await apiClient.get<{ version: string }>(`${basePath(tenantID)}/catalog/version`, undefined, { suppressErrorToast: true });
  return catalogVersion(userID, res?.version ?? '0-0');
}

interface CatalogSweep { items: CatalogItem[]; partial: boolean }

/** Reloads running now. The cold start, the version check and the background pull share one. */
const catalogSweeps = new Map<string, Promise<CatalogSweep>>();
const lastCatalogSweepAt = new Map<string, number>();
/** The version this tab has in memory, which also covers a device that cannot save the catalog. */
const loadedCatalogVersion = new Map<string, string>();

/** Reload the COMPLETE catalog, or join the reload that is already running for this outlet. */
function sweepCatalog(qc: QueryClient, tenantID: string, outletID: string, timeout: number): Promise<CatalogSweep> {
  const key = catalogKey(tenantID, outletID);
  const running = catalogSweeps.get(key);
  if (running) return running;
  lastCatalogSweepAt.set(key, Date.now());
  const sweep = runCatalogSweep(qc, tenantID, outletID, timeout).finally(() => catalogSweeps.delete(key));
  catalogSweeps.set(key, sweep);
  return sweep;
}

async function runCatalogSweep(qc: QueryClient, tenantID: string, outletID: string, timeout: number): Promise<CatalogSweep> {
  const queryKey = [FULL_CATALOG_QUERY_KEY, tenantID, outletID];
  // Read BEFORE the products, so a change during the reload is a new version afterwards.
  const version = await fetchCatalogVersion(tenantID).catch(() => null);
  // Stream pages into the live query ONLY while the grid has nothing to show — an empty
  // terminal fills as items sync. When a full set is already painted, swapping in a
  // partial one would visibly SHRINK the grid and regrow it, so the replace stays atomic.
  const painted = !!qc.getQueryData<CatalogItem[]>(queryKey)?.length;
  const { items, partial } = await fetchAllCatalogItems(tenantID, {
    timeout,
    onPage: painted ? undefined : (acc) => qc.setQueryData(queryKey, acc),
  });
  const saved = () => { if (version !== null) markCatalogSaved(tenantID, outletID, version); };
  if (!partial && version !== null) loadedCatalogVersion.set(catalogKey(tenantID, outletID), version);
  if (items.length === 0) {
    if (!partial) saved();
    return { items, partial };
  }
  const rows = toOfflineCatalogRows(tenantID, outletID, items);
  if (!partial) {
    // Full sweep → replace (not union) this outlet's cached slice, so items that vanished
    // server-side are dropped. Best-effort, non-blocking.
    void replaceCachedCatalog(tenantID, outletID, rows).then(saved)
      .catch(() => { /* offline cache is best-effort */ });
  } else if (painted) {
    // Partial sweep → we must NOT replace (that would delete every item the failed pages
    // carried), but we MUST still upsert the rows we DID fetch so their volatile stock_quantity
    // is corrected. Otherwise a stale out-of-stock (0) row survives in IndexedDB indefinitely
    // whenever full sweeps keep failing — the "terminal shows out of stock but there is none"
    // bug. cacheCatalogItems is a bulkPut (merge/upsert), so un-fetched items are preserved.
    // On a cold start nothing is kept: the next load would serve (and trust) a truncated menu.
    void cacheCatalogItems(rows)
      .catch(() => { /* offline cache is best-effort */ });
  }
  qc.setQueryData(queryKey, items);
  return { items, partial };
}

// Cooldown backstop: the reconnect effect asks for a reload on every connectivity change. The
// effective-online signal can legitimately FLAP on a genuinely weak connection — without this, a
// flapping connection turns into a full-catalog refetch storm.
const CATALOG_REVALIDATE_COOLDOWN_MS = 30_000;

/**
 * Reload the COMPLETE catalog in the background and propagate it everywhere: IndexedDB
 * (REPLACING this outlet's slice — removed/re-scoped items actually disappear) AND the TanStack
 * query cache (so any mounted terminal re-renders with the new items immediately, no refresh /
 * re-login). Failures are swallowed — the terminal keeps serving its cache. Returns the fresh set,
 * or null when skipped or failed. Without `force` it leaves a list saved a few minutes ago alone.
 * outletID scopes both caches: the server list is outlet-scoped (use-case filtered), so a
 * retail outlet must never serve/keep the hospitality outlet's menu.
 */
export async function revalidateFullCatalog(
  qc: QueryClient,
  tenantID: string,
  outletID: string,
  opts: { force?: boolean } = {},
): Promise<CatalogItem[] | null> {
  const key = catalogKey(tenantID, outletID);
  if (!tenantID || catalogSweeps.has(key)) return null;
  if (!opts.force) {
    if (savedRecently(savedCatalog(tenantID, outletID))) return null;
    if (Date.now() - (lastCatalogSweepAt.get(key) ?? 0) < CATALOG_REVALIDATE_COOLDOWN_MS) return null;
  }
  try {
    // Generous per-page timeout: large retail catalogs (BOI: ~3.8k items over ~20 pages) can
    // exceed the axios 15s default on a heavy page — the background sync then logged
    // "timeout of 15000ms exceeded" every cycle and the cache never refreshed.
    const { items, partial } = await sweepCatalog(qc, tenantID, outletID, 30_000);
    void import('@/lib/db/kv-cache').then(({ appendSyncLog }) =>
      appendSyncLog({ direction: 'pull', entity: 'catalog', status: 'ok', tenant_id: tenantID, detail: `${items.length} items${partial ? ' (partial sweep)' : ''}` }));
    return items;
  } catch (err) {
    void import('@/lib/db/kv-cache').then(({ appendSyncLog }) =>
      appendSyncLog({ direction: 'pull', entity: 'catalog', status: 'error', tenant_id: tenantID, error: err instanceof Error ? err.message : 'refresh failed' }));
    return null; // offline / transient — cache stays authoritative
  }
}

/**
 * Load the full catalog, local-cache-FIRST:
 *  - Cache has items → return it immediately (instant paint even on a slow connection). The
 *    version check (useCatalogVersionSync) reloads it when the server has a newer one.
 *  - Cache empty + online (true cold start) → block on the network once, write through.
 *  - Offline → serve the IndexedDB cache, full stop.
 */
export async function loadFullCatalog(
  tenantID: string,
  outletID: string,
  isOnline: boolean,
  qc: QueryClient,
): Promise<CatalogItem[]> {
  if (!tenantID) return [];
  // Only THIS outlet's cached slice — never another outlet's menu (server list is outlet-scoped).
  const cached = await getCachedCatalog(tenantID, outletID).catch(() => [] as OfflineCatalogItem[]);
  if (!isOnline || cached.length) return cached.map(offlineToCatalogItem);
  // Cold start: nothing cached yet for this outlet, so the network is the only source.
  // PROGRESSIVE: every fetched page streams straight into the live query, so the grid
  // starts filling after page one (~500 items) instead of blanking on "Loading menu…"
  // until a 3.8k-item sweep completes. Bounded per-page timeout: on weak wifi the terminal
  // degrades to whatever pages landed instead of hanging on the axios 15s default.
  const { items, partial } = await sweepCatalog(qc, tenantID, outletID, 10_000);
  // Finish the job in the background as soon as the sweep breaks — no user action needed.
  if (partial) void revalidateFullCatalog(qc, tenantID, outletID, { force: true });
  return items;
}

/**
 * The terminal's catalog source. Returns the COMPLETE catalog so the terminal can
 * resolve category/search/brand/pagination locally over the full set. It is
 * cache-first: IndexedDB answers instantly (even on a slow connection) while the version
 * check refreshes both caches when needed. Falls back to the local cache when offline. isError
 * means nothing is saved and the server gave no list: show that, never an empty shop.
 */
export function useFullCatalog() {
  const tenantID = useTenantID();
  const outletID = useEffectiveOutletID();
  const isOnline = useEffectiveOnline();
  const qc = useQueryClient();
  return useQuery({
    // Keyed per tenant AND outlet: the server catalog is outlet-scoped (use-case filtered),
    // so switching outlets must never serve the previous outlet's cached menu.
    queryKey: [FULL_CATALOG_QUERY_KEY, tenantID, outletID],
    queryFn: () => loadFullCatalog(tenantID, outletID, isOnline, qc),
    enabled: !!tenantID,
    staleTime: 5 * 60_000,
    networkMode: 'always',
    placeholderData: (prev) => prev,
  });
}

/**
 * Polls the cheap `GET /pos/catalog/version` fingerprint (~45s, rate-limit-exempt server-side)
 * and background-refreshes the full catalog whenever it differs from the saved one — this is how a
 * newly added inventory item appears on the terminal within a minute, with no refresh and no
 * re-login. The fingerprint bumps whenever pos-api's inventory consumers see an item, a price or a
 * stock level change. Offline → the poll pauses automatically.
 */
export function useCatalogVersionSync() {
  const tenantID = useTenantID();
  const outletID = useEffectiveOutletID();
  const isOnline = useEffectiveOnline();
  const qc = useQueryClient();
  // The version this tab last reloaded for. A reload that failed is not repeated on every poll; the
  // 5-min background pull tries it again.
  const tried = useRef('');
  useQuery({
    queryKey: [CATALOG_VERSION_QUERY_KEY, tenantID, outletID],
    queryFn: async () => {
      const version = await fetchCatalogVersion(tenantID);
      const key = catalogKey(tenantID, outletID);
      if (loadedCatalogVersion.get(key) === version) return version;
      if (savedCatalog(tenantID, outletID)?.version === version) {
        // Saved on this device before this page opened, or by another tab: read it from there.
        loadedCatalogVersion.set(key, version);
        void qc.invalidateQueries({ queryKey: [FULL_CATALOG_QUERY_KEY, tenantID, outletID] });
      } else if (!catalogSweeps.has(key) && tried.current !== `${key}/${version}`) {
        // While another reload runs, the next poll decides: it may have started before this change.
        tried.current = `${key}/${version}`;
        void revalidateFullCatalog(qc, tenantID, outletID, { force: true });
      }
      return version;
    },
    enabled: !!tenantID && isOnline,
    refetchInterval: 45_000,
    staleTime: 0,
    gcTime: 0,
  });
}

export function useCreateMenuItem() {
  const tenantID = useTenantID();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (data: { sku: string; name: string; category: string }) =>
      apiClient.post(`${basePath(tenantID)}/catalog/items`, data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['pos-catalog-items'] }),
  });
}

export interface POSCategory {
  name: string;
  /** Emoji or icon-class name for inline display. */
  icon?: string;
  /** Resolved image URL; render as <img> when present. */
  image_url?: string;
}

// Raw categories may arrive in the new typed shape ({name, icon, image_url})
// or the legacy shape (bare string names). Normalize both to POSCategory[].
type RawCategory = string | { name?: string; icon?: string; image_url?: string };

function normalizeCategories(raw: RawCategory[] | undefined): POSCategory[] {
  if (!raw) return [];
  return raw
    .map((c): POSCategory | null => {
      if (typeof c === 'string') {
        return c ? { name: c } : null;
      }
      if (c && typeof c.name === 'string' && c.name) {
        return { name: c.name, icon: c.icon || undefined, image_url: c.image_url || undefined };
      }
      return null;
    })
    .filter((c): c is POSCategory => c !== null);
}

export function useCategories() {
  const tenantID = useTenantID();
  const outletID = useEffectiveOutletID();
  const qc = useQueryClient();
  return useQuery({
    // outletID keys the cache: categories derive from the outlet-scoped catalog, so a retail
    // outlet must not paint the hospitality outlet's category tabs (and vice versa).
    queryKey: ['pos-categories', tenantID, outletID || ''],
    // IndexedDB-first: category tabs paint from cache; background revalidate keeps them fresh.
    queryFn: async () => {
      const { cacheFirst } = await import('@/lib/offline/cache-first');
      const { getDataset, datasetCacheOpts } = await import('@/lib/offline/datasets');
      return cacheFirst(
        datasetCacheOpts(getDataset('pos-categories'), tenantID, outletID || undefined, qc),
      ) as Promise<{ data: RawCategory[] }>;
    },
    enabled: !!tenantID,
    staleTime: 10 * 60_000,
    networkMode: 'always',
    select: (res) => normalizeCategories(res.data),
  });
}

// ─── Sections ───────────────────────────────────────────────────────────────

interface Section {
  id: string;
  name: string;
  slug: string;
  section_type: string;
  floor_number: number;
  sort_order: number;
  is_active: boolean;
  edges?: { tables?: Table[] };
}

export function useSections() {
  const tenantID = useTenantID();
  const outletID = useEffectiveOutletID();
  const qc = useQueryClient();
  return useQuery({
    // outletID keys the cache — sections are outlet-scoped server-side, so a second waiter
    // logging into a different outlet on a shared kiosk must never see the previous outlet's
    // stale section list.
    queryKey: ['pos-sections', tenantID, outletID],
    queryFn: async () => {
      const { cacheFirst } = await import('@/lib/offline/cache-first');
      const { getDataset, datasetCacheOpts } = await import('@/lib/offline/datasets');
      return cacheFirst(
        datasetCacheOpts(getDataset('pos-sections'), tenantID, outletID || undefined, qc),
      ) as Promise<PaginatedResponse<Section>>;
    },
    enabled: !!tenantID && !!outletID,
    staleTime: 30_000,
  });
}

// ─── Tables ─────────────────────────────────────────────────────────────────

interface Table {
  id: string;
  name: string;
  capacity: number;
  status: string;
  table_type: string;
  section_id?: string;
  x_position?: number;
  y_position?: number;
  tags?: string[];
  occupied_since?: string;
  edges?: { section?: Section };
}

export function useTables(filters?: { status?: string; sectionId?: string }) {
  const tenantID = useTenantID();
  const outletID = useEffectiveOutletID();
  const qc = useQueryClient();
  return useQuery({
    // outletID keys the cache — the server table list is outlet-scoped, so it must never be
    // served across outlets on a shared kiosk. The underlying fetch is unfiltered (cache-first
    // datasets are a single fixed query per outlet); status/section filters apply client-side
    // below so callers keep the same filtered result they had before.
    queryKey: ['pos-tables', tenantID, outletID],
    queryFn: async () => {
      const { cacheFirst } = await import('@/lib/offline/cache-first');
      const { getDataset, datasetCacheOpts } = await import('@/lib/offline/datasets');
      return cacheFirst(
        datasetCacheOpts(getDataset('pos-tables'), tenantID, outletID || undefined, qc),
      ) as Promise<PaginatedResponse<Table>>;
    },
    enabled: !!tenantID && !!outletID,
    staleTime: 10_000,
    select: (res) => {
      if (!filters?.status && !filters?.sectionId) return res;
      return {
        ...res,
        data: res.data.filter((t) =>
          (!filters.status || t.status === filters.status) &&
          (!filters.sectionId || t.section_id === filters.sectionId)),
      };
    },
  });
}

export function useUpdateTableStatus() {
  const tenantID = useTenantID();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ tableId, status }: { tableId: string; status: string }) =>
      apiClient.patch(`${basePath(tenantID)}/tables/${tableId}/status`, { status }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['pos-tables'] }),
  });
}

export interface VoidReason {
  code: string;
  label: string;
  /** The server consumes the bill's items from stock as wastage when this reason is used. */
  record_wastage: boolean;
}

/** Shown only until the outlet's own list loads (first use while offline). pos-api's
 *  outletpolicy.DefaultVoidReasons is the source; keep these codes identical. */
const FALLBACK_VOID_REASONS: VoidReason[] = [
  { code: 'duplicate', label: 'Duplicate order', record_wastage: false },
  { code: 'entered_in_error', label: 'Entered in error', record_wastage: false },
  { code: 'customer_cancelled', label: 'Customer cancelled before preparation', record_wastage: false },
  { code: 'prepared_refused', label: 'Prepared, then refused or returned', record_wastage: true },
];

/** The outlet's void reasons (outlet settings metadata void_reasons, else pos-api defaults). */
export function useVoidReasons() {
  const tenantID = useTenantID();
  const outletID = useEffectiveOutletID();
  return useQuery({
    queryKey: ['pos-void-reasons', tenantID, outletID],
    queryFn: async () => {
      const res = await apiClient.get<{ data: VoidReason[] }>(`${basePath(tenantID)}/void-reasons`, {
        params: outletID ? { outlet_id: outletID } : undefined,
      });
      return res.data?.length ? res.data : FALLBACK_VOID_REASONS;
    },
    enabled: !!tenantID,
    staleTime: 300_000,
    placeholderData: FALLBACK_VOID_REASONS,
  });
}

/** Bills rung up offline and not yet on the server (IndexedDB), so the Tables and Bills screens
 *  still show them and the waiter adds to them instead of ringing a second bill. Re-read every
 *  10s (a local IndexedDB read, no network). */
export function useQueuedOfflineOrders() {
  const tenantID = useTenantID();
  return useQuery({
    queryKey: ['pos-offline-queued-orders', tenantID],
    queryFn: async () => {
      const { getQueuedOfflineOrders } = await import('@/lib/db/pos-db');
      return getQueuedOfflineOrders(tenantID);
    },
    enabled: !!tenantID,
    networkMode: 'always',
    refetchInterval: 10_000,
  });
}

/** Provisional label for an offline bill until the server numbers it on sync. */
export function offlineOrderLabel(localId: string) {
  return `Offline ${localId.slice(0, 6).toUpperCase()}`;
}

/** Overlay queued offline dine-in bills onto the server table list: a table with no live server
 *  bill but a queued one shows as occupied with that bill (order_id = local id, offline: true). */
export function overlayOfflineTables<T extends { id: string; status?: string; order_id?: string }>(
  tables: T[],
  queued: Array<{ local_id: string; table_id?: string; total_amount: number; covers_count?: number; dead_letter?: boolean }>,
): Array<T & { offline_pending?: boolean; offline_rejected?: boolean }> {
  if (!queued.length) return tables;
  const byTable = new Map<string, (typeof queued)[number]>();
  for (const q of queued) if (q.table_id && !byTable.has(q.table_id)) byTable.set(q.table_id, q);
  return tables.map((t) => {
    const q = byTable.get(t.id);
    if (!q || t.order_id) return t;
    return {
      ...t,
      status: 'occupied',
      order_id: q.local_id,
      order_number: offlineOrderLabel(q.local_id),
      order_total: q.total_amount,
      covers: q.covers_count ?? 1,
      offline_pending: true,
      // The server refused this bill and it will not retry by itself.
      offline_rejected: !!q.dead_letter,
    };
  });
}

export function useAssignTable() {
  const tenantID = useTenantID();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ tableId, orderId }: { tableId: string; orderId: string }) =>
      apiClient.post(`${basePath(tenantID)}/tables/${tableId}/assign`, { orderId }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['pos-tables'] }),
  });
}

export function useReleaseTable() {
  const tenantID = useTenantID();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (tableId: string) =>
      apiClient.post(`${basePath(tenantID)}/tables/${tableId}/release`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['pos-tables'] }),
  });
}

export function useCreateSection() {
  const tenantID = useTenantID();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { outletId: string; name: string; sectionType?: string; floorNumber?: number; sortOrder?: number }) =>
      apiClient.post<Section>(`${basePath(tenantID)}/sections`, input),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['pos-sections'] }),
  });
}

export function useUpdateSection() {
  const tenantID = useTenantID();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ sectionId, input }: { sectionId: string; input: { name?: string; isActive?: boolean } }) =>
      apiClient.put<Section>(`${basePath(tenantID)}/sections/${sectionId}`, input),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['pos-sections'] }),
  });
}

export function useCreateTable() {
  const tenantID = useTenantID();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { outletId: string; sectionId?: string; name: string; capacity: number; tableType?: string }) =>
      apiClient.post<Table>(`${basePath(tenantID)}/tables`, input),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['pos-tables'] });
      qc.invalidateQueries({ queryKey: ['pos-sections'] });
    },
  });
}

export function useUpdateTable() {
  const tenantID = useTenantID();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ tableId, input }: { tableId: string; input: { name?: string; capacity?: number; tableType?: string; isActive?: boolean; xPosition?: number; yPosition?: number; sectionId?: string } }) =>
      apiClient.put<Table>(`${basePath(tenantID)}/tables/${tableId}`, input),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['pos-tables'] });
      qc.invalidateQueries({ queryKey: ['pos-sections'] });
    },
  });
}

export function useDeleteTable() {
  const tenantID = useTenantID();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (tableId: string) =>
      apiClient.delete(`${basePath(tenantID)}/tables/${tableId}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['pos-tables'] });
      qc.invalidateQueries({ queryKey: ['pos-sections'] });
    },
  });
}

export function useDeleteSection() {
  const tenantID = useTenantID();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (sectionId: string) =>
      apiClient.delete(`${basePath(tenantID)}/sections/${sectionId}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['pos-sections'] });
      qc.invalidateQueries({ queryKey: ['pos-tables'] });
    },
  });
}

export type { Section, Table };

// ─── Table Reservations ──────────────────────────────────────────────────────

export interface TableReservation {
  id: string;
  tenant_id: string;
  outlet_id: string;
  table_id?: string;
  guest_name: string;
  guest_phone?: string;
  guest_email?: string;
  party_size: number;
  scheduled_at: string;
  duration_minutes: number;
  status: 'pending' | 'confirmed' | 'checked_in' | 'cancelled' | 'no_show';
  notes?: string;
  special_requests?: string;
  source: string;
  cancellation_reason?: string;
  confirmed_at?: string;
  checked_in_at?: string;
  cancelled_at?: string;
  created_at: string;
}

export interface CreateReservationInput {
  outlet_id: string;
  table_id?: string;
  guest_name: string;
  guest_phone?: string;
  guest_email?: string;
  party_size: number;
  scheduled_at: string; // RFC3339
  duration_minutes?: number;
  notes?: string;
  special_requests?: string;
  source?: string;
}

export function useReservations(filters?: { date?: string; status?: string; outletId?: string; tableId?: string }) {
  const tenantID = useTenantID();
  return useQuery({
    queryKey: ['pos-reservations', tenantID, filters],
    queryFn: () =>
      apiClient.get<{ data: TableReservation[]; total: number }>(`${basePath(tenantID)}/reservations`, {
        date: filters?.date,
        status: filters?.status,
        outlet_id: filters?.outletId,
        table_id: filters?.tableId,
      }),
    enabled: !!tenantID,
    staleTime: 15_000,
  });
}

export function useAvailableSlots(params: { date: string; partySize?: number; outletId?: string }) {
  const tenantID = useTenantID();
  return useQuery({
    queryKey: ['pos-available-slots', tenantID, params],
    queryFn: () =>
      apiClient.get<{ date: string; tables: any[] }>(`${basePath(tenantID)}/reservations/available`, {
        date: params.date,
        party_size: params.partySize,
        outlet_id: params.outletId,
      }),
    enabled: !!tenantID && !!params.date,
    staleTime: 30_000,
  });
}

export function useCreateReservation() {
  const tenantID = useTenantID();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateReservationInput) =>
      apiClient.post<TableReservation>(`${basePath(tenantID)}/reservations`, input),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['pos-reservations'] });
      qc.invalidateQueries({ queryKey: ['pos-available-slots'] });
    },
  });
}

export function useUpdateReservation() {
  const tenantID = useTenantID();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, input }: { id: string; input: Partial<CreateReservationInput> }) =>
      apiClient.patch<TableReservation>(`${basePath(tenantID)}/reservations/${id}`, input),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['pos-reservations'] }),
  });
}

export function useConfirmReservation() {
  const tenantID = useTenantID();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, tableId }: { id: string; tableId?: string }) =>
      apiClient.post<TableReservation>(`${basePath(tenantID)}/reservations/${id}/confirm`, { table_id: tableId }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['pos-reservations'] });
      qc.invalidateQueries({ queryKey: ['pos-tables'] });
    },
  });
}

export function useCheckInReservation() {
  const tenantID = useTenantID();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiClient.post<TableReservation>(`${basePath(tenantID)}/reservations/${id}/check-in`, {}),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['pos-reservations'] });
      qc.invalidateQueries({ queryKey: ['pos-tables'] });
    },
  });
}

export function useCancelReservation() {
  const tenantID = useTenantID();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, reason }: { id: string; reason?: string }) =>
      apiClient.post<TableReservation>(`${basePath(tenantID)}/reservations/${id}/cancel`, { reason }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['pos-reservations'] });
      qc.invalidateQueries({ queryKey: ['pos-tables'] });
      qc.invalidateQueries({ queryKey: ['pos-available-slots'] });
    },
  });
}

// ─── Orders ─────────────────────────────────────────────────────────────────

interface POSOrder {
  id: string;
  order_number: string;
  status: string;
  /** Money fields are serialized with omitempty server-side — zero values arrive as
   * missing keys, so consumers must treat them as optional. */
  subtotal?: number;
  tax_total?: number;
  total_amount?: number;
  currency: string;
  created_at: string;
  /** Human-readable table label (hospitality orders), e.g. "Table 4". */
  table_reference?: string;
  edges?: { lines?: any[]; payments?: any[] };
}

function orderQueryOptions(tenantID: string, id: string) {
  return {
    queryKey: ['pos-order', tenantID, id],
    queryFn: () => apiClient.get<POSOrder>(`${basePath(tenantID)}/orders/${id}`),
  };
}

export function useOrder(id: string) {
  const tenantID = useTenantID();
  return useQuery({
    ...orderQueryOptions(tenantID, id),
    enabled: !!tenantID && !!id,
  });
}

/** Warms the ['pos-order', tenantID, id] cache BEFORE navigating to Edit Sale / Resume Sale — by
 * the time the target page's own `useOrder(id)` mounts, the query is often already resolved, so
 * the cart populates immediately instead of blanking while a cold `GET /orders/{id}` round-trips.
 * Call from a hover/pointerdown handler on the triggering row/button (see sales-list-view.tsx). */
export function prefetchOrder(qc: QueryClient, tenantID: string, id: string) {
  if (!tenantID || !id) return;
  void qc.prefetchQuery(orderQueryOptions(tenantID, id));
}

/** Advanced All-Sales filters. All optional; omitted values are not sent. */
export interface OrderListFilters {
  status?: string;          // CSV of order statuses (e.g. "completed,refunded")
  staffId?: string;         // legacy alias for userId
  userId?: string;
  outletId?: string;        // business location; "all" lists every outlet
  from?: string;            // YYYY-MM-DD or RFC3339
  to?: string;
  customer?: string;        // phone or name (contains)
  paymentStatus?: string;   // paid | due | partial
  paymentMethod?: string;   // tender type (cash, card, cheque, bank_transfer, ...)
  shippingStatus?: string;
  source?: string;          // pos_terminal | back_office | all
  subscriptions?: boolean;
  minTotal?: number;        // order-total range lower bound (payable)
  maxTotal?: number;        // order-total range upper bound (payable)
  orderNumber?: string;
  kdsStationId?: string;    // orders with a line routed to this KDS station
  category?: string;        // orders with a line in this catalog category
  sku?: string;             // orders containing this catalog item (track how a product has sold)
  orderSubtype?: string;    // e.g. service_job: the services job list and the jobs dashboard
  limit?: number;
  page?: number;
}

/** True when the request is the plain "latest sales" page-1 list (no filters) — the only
 *  shape the offline `recent-orders` dataset mirrors, so it's the only one that may
 *  serve/refresh that cache. */
function isDefaultOrderList(filters?: OrderListFilters): boolean {
  if (!filters) return true;
  const { limit: _l, page, ...rest } = filters;
  return (page ?? 1) === 1 && Object.values(rest).every((v) => v === undefined || v === '' || v === false);
}

/** Options for list hooks driven by a search box or live filters. */
export interface ListQueryOptions {
  /** Keep the current rows on screen while the next filter's rows load (no flicker to empty). */
  keepPrevious?: boolean;
}

export function useOrders(filters?: OrderListFilters, options: ListQueryOptions = {}) {
  const tenantID = useTenantID();
  const outletID = useEffectiveOutletID();
  return useQuery({
    queryKey: ['pos-orders', tenantID, filters],
    placeholderData: options.keepPrevious ? keepPreviousData : undefined,
    queryFn: async ({ signal }) => {
      const fetchList = () =>
      apiClient.get<{ data: POSOrder[]; total: number; meta?: { total: number; page: number; limit: number } }>(
        `${basePath(tenantID)}/orders`,
        {
          status: filters?.status,
          staff_id: filters?.staffId,
          user_id: filters?.userId,
          outlet_id: filters?.outletId,
          from: filters?.from,
          to: filters?.to,
          customer: filters?.customer,
          payment_status: filters?.paymentStatus,
          payment_method: filters?.paymentMethod,
          shipping_status: filters?.shippingStatus,
          source: filters?.source,
          subscriptions: filters?.subscriptions ? 'true' : undefined,
          min_total: filters?.minTotal != null ? String(filters.minTotal) : undefined,
          max_total: filters?.maxTotal != null ? String(filters.maxTotal) : undefined,
          order_number: filters?.orderNumber,
          kds_station_id: filters?.kdsStationId,
          category: filters?.category,
          sku: filters?.sku,
          order_subtype: filters?.orderSubtype,
          limit: filters?.limit ?? 20,
          page: filters?.page ?? 1,
          sort: 'created_at',
          order: 'desc',
        },
        { signal },
      );
      // Offline resilience for the default "latest sales" list only: write it through to
      // the recent-orders dataset online, serve that cache when the network is out. Filtered
      // views still require connectivity (we never fake filtered results from a page-1 cache).
      const { kvKey, setKV, getKV } = await import('@/lib/db/kv-cache');
      const cacheKey = kvKey('recent-orders', tenantID, outletID || undefined);
      if (!isDefaultOrderList(filters)) return fetchList();
      try {
        const res = await fetchList();
        await setKV(cacheKey, tenantID, res).catch(() => {});
        return res;
      } catch (err) {
        const { isNetworkShapedError } = await import('@/lib/connectivity');
        // A cancelled request (signal fired) is not an outage: never answer it from the cache.
        if (!signal.aborted && isNetworkShapedError(err)) {
          const cached = await getKV<Awaited<ReturnType<typeof fetchList>>>(cacheKey);
          if (cached !== undefined) return cached;
        }
        throw err;
      }
    },
    enabled: !!tenantID,
    staleTime: 15_000,
    networkMode: 'always',
  });
}

/** Aggregate footer for the All-Sales / POS-Sales list — sums the WHOLE filtered set
 *  (every page), computed server-side from the same filters the list uses. */
export interface OrdersSummary {
  count: number;            // rows aggregated (== total_matching unless capped)
  total_matching: number;   // full count of rows matching the filters
  truncated: boolean;       // total_matching exceeded the server aggregation cap
  item_count: number;
  sum_total: number;
  sum_paid: number;
  sum_due: number;
  sum_return: number;
  status_counts: Record<string, number>; // paid|partial|due|overdue|refunded|voided|cancelled|draft
  status_amounts: Record<string, number>; // same keys -> KSh total for that status (incl. voided/draft)
  method_counts: Record<string, number>; // cash|card|mpesa|...|multiple
  method_amounts: Record<string, number>; // same keys -> KSh total settled by that method
}

/** Totals for the sales list footer. Deliberately page-INDEPENDENT: the query key drops
 *  page/limit so paging through the list never refetches (or changes) the grand totals. */
export function useOrdersSummary(filters?: OrderListFilters, options: ListQueryOptions = {}) {
  const tenantID = useTenantID();
  // Strip pagination from the cache key — the summary spans all pages of a given filter set.
  const { page: _page, limit: _limit, ...scope } = filters ?? {};
  return useQuery({
    queryKey: ['pos-orders-summary', tenantID, scope],
    placeholderData: options.keepPrevious ? keepPreviousData : undefined,
    queryFn: ({ signal }) =>
      apiClient.get<OrdersSummary>(`${basePath(tenantID)}/orders/summary`, {
        status: filters?.status,
        staff_id: filters?.staffId,
        user_id: filters?.userId,
        outlet_id: filters?.outletId,
        from: filters?.from,
        to: filters?.to,
        customer: filters?.customer,
        payment_status: filters?.paymentStatus,
        payment_method: filters?.paymentMethod,
        shipping_status: filters?.shippingStatus,
        source: filters?.source,
        subscriptions: filters?.subscriptions ? 'true' : undefined,
        min_total: filters?.minTotal != null ? String(filters.minTotal) : undefined,
        max_total: filters?.maxTotal != null ? String(filters.maxTotal) : undefined,
        order_number: filters?.orderNumber,
        kds_station_id: filters?.kdsStationId,
        category: filters?.category,
        sku: filters?.sku,
      }, { signal }),
    enabled: !!tenantID,
    staleTime: 15_000,
    networkMode: 'always',
  });
}

/** Quotations for the Recent-Transactions "Quotation" tab (proxied from treasury). */
export function useQuotations(params?: { page?: number; limit?: number; status?: string }, enabled = true) {
  const tenantID = useTenantID();
  return useQuery({
    queryKey: ['pos-quotations', tenantID, params],
    queryFn: () =>
      apiClient.get<{ data: any[]; total: number; meta?: { total: number } }>(
        `${basePath(tenantID)}/quotations`,
        { page: params?.page ?? 1, limit: params?.limit ?? 10, status: params?.status },
      ),
    enabled: !!tenantID && enabled,
    staleTime: 15_000,
  });
}

/** Quotation lifecycle action (send | accept | decline | cancel) — proxied to treasury's
 *  S2S routes, the SAME handlers treasury-ui's action menu calls (accept → invoice).
 *  Manager-gated server-side (pos.orders.manage). */
export function useQuotationAction() {
  const tenantID = useTenantID();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ quotationId, action }: { quotationId: string; action: 'send' | 'accept' | 'decline' | 'cancel' }) =>
      apiClient.post(`${basePath(tenantID)}/quotations/${quotationId}/${action}`, {}),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['pos-quotations'] }),
  });
}

/** Update a quotation in place (PUT/PATCH passthrough to treasury's UpdateQuotation —
 *  draft-only, same validation treasury-ui edits run through). */
export function useUpdateQuotation() {
  const tenantID = useTenantID();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ quotationId, body }: { quotationId: string; body: Record<string, unknown> }) =>
      apiClient.patch(`${basePath(tenantID)}/quotations/${quotationId}`, body),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['pos-quotations'] }),
  });
}

/** A named delivery area from logistics (fee is what logistics charges inside it). */
export interface DeliveryArea {
  id: string;
  name: string;
  fee: number;
  free: boolean;
  aliases?: string[];
  center?: { lat: number; lng: number };
}

/** Logistics' delivery quote; `fee` is authoritative and pos-api re-quotes it on save. */
export interface DeliveryQuote {
  serviceable: boolean;
  reason?: string;
  fee: number;
  free: boolean;
  currency: string;
  distance_km?: number;
  zone?: { id: string; name: string };
}

/** The tenant's delivery areas (logistics owns them) for the terminal's area picker. */
export function useDeliveryAreas(outletId: string | undefined, enabled = true) {
  const tenantID = useTenantID();
  return useQuery({
    queryKey: ['pos-delivery-areas', tenantID, outletId],
    queryFn: async () => {
      const data = await apiClient.get<{ areas?: DeliveryArea[] }>(
        `${basePath(tenantID)}/delivery-areas`,
        { outlet_id: outletId },
        { suppressErrorToast: true },
      );
      return (data?.areas ?? []).sort((a, b) => a.name.localeCompare(b.name));
    },
    enabled: enabled && !!tenantID,
    staleTime: 5 * 60 * 1000,
  });
}

/** Live delivery fee for a dropoff point, from the same quote online checkout uses. */
export function useDeliveryQuote(point: { lat: number; lng: number } | null, outletId: string | undefined, orderTotal: number) {
  const tenantID = useTenantID();
  // Round the total so typing quantities does not refetch on every cent.
  const total = Math.round(orderTotal);
  return useQuery({
    queryKey: ['pos-delivery-quote', tenantID, outletId, point?.lat, point?.lng, total],
    queryFn: async () => {
      return apiClient.get<DeliveryQuote>(
        `${basePath(tenantID)}/delivery-quote`,
        { lat: point!.lat, lng: point!.lng, outlet_id: outletId, order_total: total },
        { suppressErrorToast: true },
      );
    },
    enabled: !!tenantID && !!point,
    staleTime: 60 * 1000,
  });
}

/** Edit Shipping (All-Sales action) — updates shipping status/address/charges. */
export function useUpdateShipping() {
  const tenantID = useTenantID();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (data: { orderId: string; shipping_status?: string; shipping_address?: string; shipping_details?: string; shipping_amount?: number; tracking_number?: string; delivered_to?: string; delivery_person?: string; delivery_phone?: string }) =>
      apiClient.patch(`${basePath(tenantID)}/orders/${data.orderId}/shipping`, data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['pos-orders'] }),
  });
}

/** New Sale Notification / receipt-share (All-Sales action) — (re)sends the customer their
 * receipt by email or WhatsApp (each carries a durable public download link). */
export function useNotifySale() {
  const tenantID = useTenantID();
  return useMutation({
    mutationFn: (data: { orderId: string; phone?: string; email?: string; channel?: 'email' | 'whatsapp' }) =>
      apiClient.post(`${basePath(tenantID)}/orders/${data.orderId}/notify`, {
        phone: data.phone, email: data.email, channel: data.channel,
      }),
  });
}

/** "Share via WhatsApp" wa.me quick action — resolves the order's durable public receipt link
 * (+ its on-file customer phone) client-side, so the cashier's own WhatsApp app can send it
 * without a notifications-service round-trip. */
export function useReceiptShareLink() {
  const tenantID = useTenantID();
  return useMutation({
    mutationFn: (orderId: string) =>
      apiClient.get<{ download_link: string; customer_phone: string }>(
        `${basePath(tenantID)}/orders/${orderId}/receipt/share-link`,
      ),
  });
}

/** View Payments (All-Sales action) — lists an order's payments (detailed rows with
 * tender name/type, note and a voidable flag). */
export function useOrderPayments(orderId: string, enabled = true) {
  const tenantID = useTenantID();
  return useQuery({
    queryKey: ['pos-order-payments', tenantID, orderId],
    queryFn: () => apiClient.get<any>(`${basePath(tenantID)}/orders/${orderId}/payments`),
    enabled: !!tenantID && !!orderId && enabled,
  });
}

/** Edit a recorded payment's descriptive fields — reference/note/date/tender, never the
 * amount (void + re-record to change money). Manager-only; manual tenders only. */
export function useUpdateOrderPayment() {
  const tenantID = useTenantID();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (data: { orderId: string; paymentId: string; reference?: string; note?: string; occurred_at?: string; tender_id?: string }) =>
      apiClient.patch(`${basePath(tenantID)}/orders/${data.orderId}/payments/${data.paymentId}`, {
        reference: data.reference, note: data.note, occurred_at: data.occurred_at, tender_id: data.tender_id,
      }),
    onSuccess: (_d, v) => {
      qc.invalidateQueries({ queryKey: ['pos-order-payments', tenantID, v.orderId] });
      qc.invalidateQueries({ queryKey: ['pos-orders'] });
    },
  });
}

/** Void (soft-delete) a recorded payment — reversing treasury entry, paid totals recomputed,
 * completed order reopens if no longer covered. Manager-only; manual tenders only. */
export function useVoidOrderPayment() {
  const tenantID = useTenantID();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (data: { orderId: string; paymentId: string; reason?: string }) =>
      apiClient.delete(`${basePath(tenantID)}/orders/${data.orderId}/payments/${data.paymentId}`, {
        data: { reason: data.reason },
      }),
    onSuccess: (_d, v) => {
      qc.invalidateQueries({ queryKey: ['pos-order-payments', tenantID, v.orderId] });
      qc.invalidateQueries({ queryKey: ['pos-orders'] });
    },
  });
}

/** Send the customer a payment-received confirmation for one payment (View Payments action). */
export function useNotifyOrderPayment() {
  const tenantID = useTenantID();
  return useMutation({
    mutationFn: (data: { orderId: string; paymentId: string }) =>
      apiClient.post(`${basePath(tenantID)}/orders/${data.orderId}/payments/${data.paymentId}/notify`, {}),
  });
}

// 'retail' = a plain walk-in counter sale (retail/services terminals) — the server
// enum's non-hospitality subtype; dine_in/takeaway/… are hospitality/quick-service concepts.
// 'service_job' = a services job order (printing, garage, laundry) that goes through the production
// board and is paid at collection.
export type OrderSubtype = 'dine_in' | 'takeaway' | 'room_service' | 'delivery' | 'bar_tab' | 'retail' | 'service_job';

interface CreateOrderInput {
  /** The sale attempt's stable key (client_reference + Idempotency-Key). The terminal keeps one per
   *  cart until the sale is accepted, so a retry, a double tap or a reload re-sends the SAME key and
   *  the server returns the order it already made instead of a second one. Minted here when absent. */
  clientReference?: string;
  /** The key of the unpaid order made for an earlier version of this cart. pos-api voids it as a
   *  duplicate of this one when no money is on it (lib/pos/open-order.ts). */
  replacesClientReference?: string;
  outletId: string;
  deviceId?: string;
  currency?: string;
  orderSubtype?: OrderSubtype | 'retail';
  tableId?: string;
  discountAmount?: number;
  /** Which Promotion produced discountAmount, when it came from a real applied deal/promo code
   *  (as opposed to a manager's free-form discount). Lets the server enforce that promotion's
   *  usage_limit/max_units_per_customer redemption cap at order-creation time. */
  promotionId?: string;
  coversCount?: number;
  customerPhone?: string;
  customerName?: string;
  /** Who is credited with SERVING this sale — only sent when it differs from the current
   *  session's user (the resume-and-modify supersede flow on Add Sale, so the finalized sale
   *  keeps crediting the original drafter instead of resetting to whoever finishes it). */
  servedByUserId?: string;
  ageVerified?: boolean;
  discountReason?: string;
  approvalToken?: string;
  /** One-time approval CODE a manager generated remotely (alternative to a live step-up token),
   *  for the over-limit discount / price-override / order-adjustment approval. Verified server-side. */
  approvalCode?: string;
  /** Manager quick-edit: order-level tax added on top of per-line tax. */
  orderTaxAmount?: number;
  /** Manager quick-edit: additional costs {packaging, service, shipping} included in the total. */
  charges?: Record<string, number>;
  /** Order-level metadata (e.g. delivery_address/delivery_lat/delivery_lng/delivery_notes for delivery orders). */
  metadata?: Record<string, unknown>;
  /** Origin of the sale: "pos_terminal" (default) or "back_office" (the Add Sale flow). */
  source?: 'pos_terminal' | 'back_office';
  /** Admin/manager backdate-at-entry ("YYYY-MM-DD"). Requires pos.orders.manage server-side —
   *  callers gate the UI control on the same permission so a non-privileged user never sends one. */
  businessDate?: string;
  lines: Array<{
    catalog_item_id: string;
    sku: string;
    name: string;
    /** Catalog category name — drives KDS station routing (kitchen vs bar) server-side; without
     *  it, routing falls back to fragile name-substring matching (see kitchen-bar-print.ts). */
    category?: string;
    quantity: number;
    unit_price: number;
    total_price: number;
    course_number?: number;
    metadata?: Record<string, unknown>;
    /** Per-line tax as charged at the till (treasury-enriched catalog) — keeps the server's
     *  payable identical to the rung-up amount (no phantom flat VAT on inclusive prices). */
    tax_code_id?: string;
    price_includes_tax?: boolean;
    tax_rate?: number;
  }>;
}

export function useCreateOrder() {
  const tenantID = useTenantID();
  const tenantSlug = useTenantSlug();
  const outletID = useOutletID();
  const isOnline = useEffectiveOnline();
  const qc = useQueryClient();
  return useMutation({
    // Generate the client reference up front and use it on BOTH paths: offline it is the
    // IndexedDB local_id; online it is sent as client_reference + Idempotency-Key so the
    // backend dedups a replayed (or lost-response) submission into a single order.
    mutationFn: async (data: CreateOrderInput) => {
      const localId = data.clientReference || uuidv4();
      const queueOffline = async () => {
        // The whole line, not a list of fields: the modifiers, notes and course live in metadata
        // and course_number, and picking fields dropped them from every offline sale.
        const lines: OfflineOrderLine[] = data.lines.map((l) => ({ ...l }));
        const subtotal = lines.reduce((s, l) => s + l.total_price, 0);
        const totalAmount = Math.max(0, subtotal - (data.discountAmount ?? 0));
        const cashier = useAuthStore.getState().user;
        await saveDraftOrder({
          rung_up_by_user_id: cashier?.id,
          rung_up_by_name: cashier?.fullName,
          rung_up_device: deviceSnapshot(),
          order_subtype: data.orderSubtype,
          customer_name: data.customerName,
          customer_phone: data.customerPhone,
          // Everything the online path sends, so the synced order keeps its table, covers,
          // discount and charges (pos-api seats the table itself on create).
          device_id: data.deviceId,
          table_id: data.tableId,
          covers_count: data.coversCount,
          served_by_user_id: data.servedByUserId,
          age_verified: data.ageVerified,
          discount_amount: data.discountAmount,
          discount_reason: data.discountReason,
          promotion_id: data.promotionId,
          order_tax_amount: data.orderTaxAmount,
          charges: data.charges,
          approval_token: data.approvalToken,
          approval_code: data.approvalCode,
          metadata: data.metadata,
          source: data.source,
          business_date: data.businessDate,
          replaces_client_reference: data.replacesClientReference,
          local_id: localId,
          tenant_id: tenantID,
          tenant_slug: tenantSlug,
          outlet_id: data.outletId || outletID,
          currency: data.currency ?? 'KES',
          subtotal,
          tax_total: 0,
          total_amount: totalAmount,
          lines,
          created_at: new Date().toISOString(),
          synced: false,
        });
        // Correct the local oversell guard's stock snapshot immediately — otherwise the SAME
        // terminal can sell the last cached unit of a SKU twice in a row for the rest of the
        // outage, since offline sales never touched stock_quantity before this. Best-effort:
        // never let a cache-consistency slip block/duplicate the sale itself.
        void decrementCachedStock(lines.map((l) => ({ catalog_item_id: l.catalog_item_id, quantity: l.quantity }))).catch(() => {});
        // Shape mirrors the server order enough for the place-order → payment handoff;
        // id === local_id so downstream offline payment can attach via isLocalOrder.
        return { id: localId, order_id: localId, local_id: localId, offline: true, status: 'open' };
      };
      if (!isOnline) return queueOffline();
      try {
        const res = await apiClient.post<{ id: string; order_number: string; total_amount?: number; paid_total?: number }>(
          `${basePath(tenantID)}/orders`,
          {
            outlet_id: data.outletId,
            device_id: data.deviceId,
            currency: data.currency ?? 'KES',
            order_subtype: data.orderSubtype ?? 'dine_in',
            table_id: data.tableId,
            covers_count: data.coversCount,
            customer_phone: data.customerPhone,
            customer_name: data.customerName,
            served_by_user_id: data.servedByUserId,
            age_verified: data.ageVerified,
            discount_amount: data.discountAmount,
            discount_reason: data.discountReason,
            promotion_id: data.promotionId,
            order_tax_amount: data.orderTaxAmount,
            charges: data.charges,
            approval_token: data.approvalToken,
            approval_code: data.approvalCode,
            metadata: data.metadata,
            lines: data.lines,
            client_reference: localId,
            source: data.source,
            business_date: data.businessDate,
            replaces_client_reference: data.replacesClientReference,
          },
          idemHeaders(localId),
        );
        return { ...res, offline: false };
      } catch (err) {
        // Write-behind: a NETWORK-shaped failure (timeout/unreachable/gateway — weak wifi
        // reads as "online") queues the sale instead of erroring at the till. Same localId
        // ⇒ if the server actually processed the lost request, the replay dedups via
        // client_reference/Idempotency-Key. Business 4xx/500 still throws.
        const { isNetworkShapedError, isIdempotencyInFlight } = await import('@/lib/connectivity');
        // 409 in_flight: the first send under this key is still being processed. Queue it under
        // the same key; the drain's backoff replays it and gets the finished order back.
        if (isIdempotencyInFlight(err)) return queueOffline();
        if (!isNetworkShapedError(err)) throw err;
        toast.info('Network unreachable — sale saved offline and will sync automatically.');
        return queueOffline();
      }
    },
    // Must run even when navigator.onLine is false — we handle offline internally
    // (write to IndexedDB). Without this, React Query pauses the mutation offline and the
    // sale is never queued.
    networkMode: 'always',
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['pos-orders'] });
      invalidateCatalogCaches(qc);
    },
  });
}

export function useUpdateOrderStatus() {
  const tenantID = useTenantID();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ orderId, status }: { orderId: string; status: string }) =>
      apiClient.patch(`${basePath(tenantID)}/orders/${orderId}/status`, { status }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['pos-orders'] }),
  });
}

export function useVoidOrder() {
  const tenantID = useTenantID();
  const tenantSlug = useTenantSlug();
  const isOnline = useEffectiveOnline();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ orderId, reason, approvalToken, voidCode, reasonCode }: { orderId: string; reason: string; approvalToken?: string; voidCode?: string; reasonCode?: string }) => {
      const localId = uuidv4();
      const queueOffline = async () => {
        // If voiding an offline (not-yet-synced) order, key by local_order_id so the void
        // syncs after the order resolves a server id.
        const { getOfflineOrderByLocalId, saveDraftVoid, restoreCachedStock } = await import('@/lib/db/pos-db');
        const localOrder = await getOfflineOrderByLocalId(orderId);
        await saveDraftVoid({
          local_id: localId,
          server_order_id: localOrder ? undefined : orderId,
          local_order_id: localOrder ? orderId : undefined,
          reason,
          reason_code: reasonCode,
          approval_token: approvalToken,
          tenant_id: tenantID,
          tenant_slug: tenantSlug,
          created_at: new Date().toISOString(),
          synced: false,
        });
        // Voiding a still-local (not-yet-synced) offline order reverses the stock decrement
        // applied when it was queued — otherwise the void leaves the cached on-hand snapshot
        // permanently short, blocking legitimate further offline sales of the same SKU.
        if (localOrder) {
          void restoreCachedStock(
            localOrder.lines.map((l) => ({ catalog_item_id: l.catalog_item_id, quantity: l.quantity })),
          ).catch(() => {});
        }
        return { offline: true };
      };
      if (!isOnline) return queueOffline();
      try {
        return await apiClient.patch(
          `${basePath(tenantID)}/orders/${orderId}/void`,
          { reason, reason_code: reasonCode, approval_token: approvalToken, void_code: voidCode },
          idemHeaders(localId),
        );
      } catch (err) {
        // Write-behind on weak wifi — same localId, so a replay dedups server-side.
        // NOTE: void_code is validated server-side and can expire before the queue drains,
        // so only approval_token voids queue; a void-code void on a dead network still errors.
        const { isNetworkShapedError } = await import('@/lib/connectivity');
        if (!isNetworkShapedError(err) || voidCode) throw err;
        toast.info('Network unreachable — void saved offline and will sync automatically.');
        return queueOffline();
      }
    },
    networkMode: 'always',
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['pos-orders'] });
      invalidateCatalogCaches(qc);
    },
  });
}

/**
 * useDeleteDraft permanently removes a DRAFT (saved-but-unpaid) sale via DELETE /orders/{id}.
 * RBAC is enforced server-side: a manager/admin (pos.orders.manage) deletes any draft, a cashier
 * only their own — the client also hides the button accordingly, but the server is the boundary.
 * Only draft-status orders are deletable (the backend 409s otherwise). Invalidates the orders
 * cache so the drafts list drops the row immediately.
 */
export function useDeleteDraft() {
  const tenantID = useTenantID();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (orderId: string) =>
      apiClient.delete(`${basePath(tenantID)}/orders/${orderId}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['pos-orders'] }),
  });
}

/** One order a bulk operation did NOT apply to, with pos-api's machine-readable reason:
 *  invalid_id | not_found | not_draft | not_owner | already_voided | finalized | internal_error. */
export interface BulkOrderSkip {
  id: string;
  reason: string;
}

/**
 * useBulkDeleteDrafts removes a batch of DRAFT sales via POST /orders/bulk-delete. Per-order
 * rules are identical to the single DeleteDraft (draft-only; pos.orders.manage deletes any,
 * others only their own) — ineligible ids come back under `skipped` with a reason instead of
 * failing the whole call, so the Drafts list can toast an accurate summary.
 */
export function useBulkDeleteDrafts() {
  const tenantID = useTenantID();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (orderIds: string[]) =>
      apiClient.post<{ deleted: number; skipped: BulkOrderSkip[] }>(
        `${basePath(tenantID)}/orders/bulk-delete`,
        { order_ids: orderIds },
      ),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['pos-orders'] }),
  });
}

/**
 * useBulkVoidOrders voids a batch of unsettled orders via POST /orders/bulk-void with ONE
 * shared reason. Route-gated server-side to pos.orders.manage. Already-voided orders and
 * finalized sales (completed/paid/closed — ledger + KRA eTIMS state; must be reversed via a
 * return/refund) come back under `skipped`. Also refreshes the sales-summary footer, which a
 * mass void changes.
 */
export function useBulkVoidOrders() {
  const tenantID = useTenantID();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ orderIds, reason }: { orderIds: string[]; reason: string }) =>
      apiClient.post<{ voided: number; skipped: BulkOrderSkip[] }>(
        `${basePath(tenantID)}/orders/bulk-void`,
        { order_ids: orderIds, reason },
      ),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['pos-orders'] });
      qc.invalidateQueries({ queryKey: ['pos-orders-summary'] });
    },
  });
}

/**
 * useVoidOrderLine soft-voids a SINGLE line off an open bill (partial voiding) — e.g. one item
 * became unavailable (an ingredient ran out) while the rest of the order stands. Mirrors
 * useVoidOrder's online + offline-queue + idempotency shape, but keyed by line_id so the
 * offline-sync worker replays it against POST …/lines/{lineID}/void. The line is kept for audit
 * (voided_qty) rather than deleted, and pos-api reduces the order totals by the voided value.
 * `qty` is optional; omit it to void the whole line, pass a smaller number for a partial-qty void.
 */
export function useVoidOrderLine() {
  const tenantID = useTenantID();
  const tenantSlug = useTenantSlug();
  const isOnline = useEffectiveOnline();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ orderId, lineId, qty, reason, approvalToken, voidCode }: { orderId: string; lineId: string; qty?: number; reason: string; approvalToken?: string; voidCode?: string }) => {
      const localId = uuidv4();
      const queueOffline = async () => {
        const { getOfflineOrderByLocalId, saveDraftVoid } = await import('@/lib/db/pos-db');
        const localOrder = await getOfflineOrderByLocalId(orderId);
        await saveDraftVoid({
          local_id: localId,
          server_order_id: localOrder ? undefined : orderId,
          local_order_id: localOrder ? orderId : undefined,
          line_id: lineId,
          reason,
          approval_token: approvalToken,
          tenant_id: tenantID,
          tenant_slug: tenantSlug,
          created_at: new Date().toISOString(),
          synced: false,
        });
        return { offline: true };
      };
      // A one-time void code is validated server-side and can expire before an offline queue drains,
      // so a code-approved void must not queue — only token/self-approved voids write behind.
      if (!isOnline && !voidCode) return queueOffline();
      try {
        return await apiClient.post(
          `${basePath(tenantID)}/orders/${orderId}/lines/${lineId}/void`,
          { qty, reason, approval_token: approvalToken, void_code: voidCode },
          idemHeaders(localId),
        );
      } catch (err) {
        // Write-behind on weak wifi — same localId, so a replay dedups server-side.
        const { isNetworkShapedError } = await import('@/lib/connectivity');
        if (!isNetworkShapedError(err) || voidCode) throw err;
        toast.info('Network unreachable — item void saved offline and will sync automatically.');
        return queueOffline();
      }
    },
    networkMode: 'always',
    onSuccess: (_d, v) => {
      qc.invalidateQueries({ queryKey: ['pos-orders'] });
      qc.invalidateQueries({ queryKey: ['pos-order', tenantID, v.orderId] });
      qc.invalidateQueries({ queryKey: ['pos-tables'] });
      invalidateCatalogCaches(qc);
    },
  });
}

/**
 * useGenerateVoidCode lets a manager generate a one-time, order-scoped code to SHARE with a
 * waiter/cashier so they can void a specific bill when the manager isn't at the terminal.
 */
export function useGenerateVoidCode() {
  const tenantID = useTenantID();
  return useMutation({
    mutationFn: ({ orderId, reason }: { orderId: string; reason?: string }) =>
      apiClient.post<{ code: string; order_number: string; expires_at: string; expires_in: number; approver_name: string }>(
        `${basePath(tenantID)}/orders/${orderId}/void-code`,
        { reason },
      ),
  });
}

/** One tracked step of a Delete-Sale run (mirrors pos-api's ReversalStepJSON shape). */
export interface SaleDeleteStep {
  step: string;
  service: string;
  status: string;
  detail?: string;
  ref?: string;
  at?: string;
}

export interface SaleDeleteResult {
  branch: 'fiscalized' | 'non_fiscalized';
  order_id: string;
  steps: SaleDeleteStep[];
  shred_id?: string;
}

/**
 * useDeleteSale runs the tenant-admin Delete-Sale ("shred") tool on a FINALIZED sale
 * (POST /orders/{id}/delete — pos.orders.delete, admin by default). A sale already reported to
 * KRA (has a treasury tax invoice) is reversed + soft-marked deleted, never hard-removed; a
 * plain cash sale is genuinely hard-deleted (ledger + pos rows) with a permanent POSSaleShred
 * audit snapshot left behind. Distinct from useVoidOrder (the existing "Delete" sales-list
 * action, which soft-voids a still-correctable sale) — this is the stronger, admin-gated tool
 * for a settled sale the tenant wants gone for good.
 */
export function useDeleteSale() {
  const tenantID = useTenantID();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ orderId, reason }: { orderId: string; reason: string }) =>
      apiClient.post<SaleDeleteResult>(`${basePath(tenantID)}/orders/${orderId}/delete`, { reason }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['pos-orders'] });
      invalidateCatalogCaches(qc);
    },
  });
}

// EditSaleLine is one line of the FULL desired final state sent to POST /orders/{id}/edit —
// the server diffs this against the order's live lines itself (line_id omitted = new line).
export interface EditSaleLine {
  line_id?: string;
  catalog_item_id?: string;
  sku: string;
  name: string;
  quantity: number;
  unit_price: number;
  tax_code_id?: string;
  price_includes_tax?: boolean;
  tax_rate?: number;
}

export interface EditSaleResult {
  order_id: string;
  sale_edit_id: string;
  kind: 'reduction' | 'increase' | 'mixed' | 'price_only';
  fiscalized: boolean;
  linked_reversal_id?: string;
  linked_return_id?: string;
  linked_addendum_order_id?: string;
  price_only_lines_skipped?: string[];
}

/**
 * useEditSale is the SINGLE centralized entry point for editing a finalized sale
 * (POST /orders/{id}/edit — pos.orders.edit_finalized, admin by default). Send the FULL
 * desired line set (not a pre-diffed reductions/increases split) — the backend loads the
 * live order and diffs server-side, then branches per-line by the order's ACTUAL
 * fiscalization status: non-fiscalized edits (any mix of add/reduce/increase/remove) are
 * applied truly in place on the SAME order (no new order, no new receipt); fiscalized
 * reductions become a real auto-completed return + credit note, fiscalized increases keep
 * the existing linked-addendum-order behavior. Replaces the old two-call
 * useApplyEditSale + useCreateOrder(metadata.related_order_id) split — that diff used to be
 * computed client-side against a snapshot that could go stale across repeated edits (the
 * exact bug behind "reducing qty does nothing"); the server now owns the diff.
 */
export function useEditSale() {
  const tenantID = useTenantID();
  const qc = useQueryClient();
  return useMutation({
    // customerName/customerIdentifier let the caller attach a real customer to an order that
    // doesn't have one. Only needed when an increase is DELIBERATELY billed to that customer's
    // account (increaseSettlement: 'credit') — the backend otherwise mirrors whatever the
    // order's own tender already was (a cash sale's top-up is collected as cash, needing no
    // customer at all; see saleedit.resolveIncreaseSettlement). increaseSettlement/
    // externalReference are optional overrides — omit both to get that safe default.
    mutationFn: ({ orderId, reason, lines, customerName, customerIdentifier, increaseSettlement, externalReference }: {
      orderId: string; reason: string; lines: EditSaleLine[]; customerName?: string; customerIdentifier?: string;
      increaseSettlement?: string; externalReference?: string;
    }) =>
      apiClient.post<EditSaleResult>(`${basePath(tenantID)}/orders/${orderId}/edit`, {
        reason, lines, customer_name: customerName, customer_identifier: customerIdentifier,
        increase_settlement: increaseSettlement, external_reference: externalReference,
      }),
    // Invalidate every cache keyed on THIS order, not just the list — a Sell Details modal or
    // the Edit Sale page itself may still be mounted with a cached useOrder(orderId)/returns
    // query that this mutation just made stale. Found live: without this, a still-open Sell
    // Details modal (or a quick re-entry into Edit Sale on the same order) could keep showing
    // pre-edit lines/totals/returns until an unrelated full reload happened to refetch them.
    onSuccess: (_result, variables) => {
      qc.invalidateQueries({ queryKey: ['pos-orders'] });
      qc.invalidateQueries({ queryKey: ['pos-order', tenantID, variables.orderId] });
      qc.invalidateQueries({ queryKey: ['pos-order-returns', tenantID, variables.orderId] });
      qc.invalidateQueries({ queryKey: ['pos-orders-summary'] });
      invalidateCatalogCaches(qc); // a reduction/increase/removal changes stock too
      // An edit of a room-charged sale changes the folio: an increase charged to the room adds a
      // line and a decrease credits it. The request names no room, so every folio view is marked
      // stale (only mounted ones refetch; nothing is cached for a tenant without hotel views).
      invalidateRoomFolio(qc);
    },
  });
}

/**
 * useGenerateComplimentaryCode lets a manager generate a one-time, order-scoped code to SHARE
 * with a waiter/cashier so they can close a specific bill via the Complimentary/no-charge tender
 * when the manager isn't at the terminal to scan a card or type their PIN.
 */
export function useGenerateComplimentaryCode() {
  const tenantID = useTenantID();
  return useMutation({
    mutationFn: ({ orderId, reason }: { orderId: string; reason?: string }) =>
      apiClient.post<{ code: string; order_number: string; expires_at: string; expires_in: number; approver_name: string }>(
        `${basePath(tenantID)}/orders/${orderId}/complimentary-code`,
        { reason },
      ),
  });
}

export function useAddOrderLines() {
  const tenantID = useTenantID();
  const qc = useQueryClient();
  const isOnline = useEffectiveOnline();
  return useMutation({
    // Exactly-once add-to-bill. One key per batch (callers may pass the cart's attempt key so a
    // retry re-sends the same one); every line carries metadata.client_line_id = key:index, so
    // pos-api skips lines already on the bill. A network-shaped failure queues the batch (or
    // appends it to a bill that is itself still queued offline) instead of pushing the waiter to
    // ring up a second bill.
    mutationFn: async ({ orderId, lines, clientReference }: { orderId: string; lines: CreateOrderInput['lines']; clientReference?: string }) => {
      const key = clientReference || uuidv4();
      const stamped = lines.map((l, i) => ({ ...l, metadata: { ...(l.metadata ?? {}), client_line_id: `${key}:${i}` } }));
      const { getOfflineOrderByLocalId, appendLinesToOfflineOrder, saveDraftLinesAdd } = await import('@/lib/db/pos-db');
      const queueOffline = async () => {
        const local = await getOfflineOrderByLocalId(orderId);
        // Queued exactly as sent: a replay under the same key must carry the same body, or pos-api
        // refuses it (422) when the first send had landed and only its answer was lost.
        if (local && (await appendLinesToOfflineOrder(orderId, stamped))) {
          return { id: orderId, offline: true };
        }
        await saveDraftLinesAdd({
          local_id: key,
          tenant_id: tenantID,
          server_order_id: local ? local.server_order_id : orderId,
          local_order_id: local ? orderId : undefined,
          lines: stamped,
          created_at: new Date().toISOString(),
          synced: false,
        });
        return { id: orderId, offline: true };
      };
      if (!isOnline || (await getOfflineOrderByLocalId(orderId))) return queueOffline();
      try {
        const res = await apiClient.post(`${basePath(tenantID)}/orders/${orderId}/lines`, { lines: stamped }, idemHeaders(key));
        return { ...(res as object), offline: false };
      } catch (err) {
        const { isNetworkShapedError, isIdempotencyInFlight } = await import('@/lib/connectivity');
        if (!isNetworkShapedError(err) && !isIdempotencyInFlight(err)) throw err;
        toast.info('Network unreachable — items saved offline and will be added to the bill automatically.');
        return queueOffline();
      }
    },
    networkMode: 'always',
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['pos-orders'] });
      qc.invalidateQueries({ queryKey: ['pos-tables'] });
    },
  });
}

/** Manager/admin corrective tool: directly edit a persisted order line's price/qty instead
 * of requiring a raw database fix for stale-priced sales. Gated server-side on pos.orders.manage. */
export function useEditOrderLine() {
  const tenantID = useTenantID();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ orderId, lineId, unitPrice, quantity, reason, updateCatalogPrice }: {
      orderId: string; lineId: string; unitPrice?: number; quantity?: number; reason: string;
      /** Also propagate the new price to the inventory catalog (item/recipe price + any
       *  local POS override) so the correction applies to future sales, not just this order. */
      updateCatalogPrice?: boolean;
    }) =>
      apiClient.patch(`${basePath(tenantID)}/orders/${orderId}/lines/${lineId}`, {
        unit_price: unitPrice, quantity, reason, update_catalog_price: updateCatalogPrice || undefined,
      }),
    onSuccess: (_d, v) => {
      qc.invalidateQueries({ queryKey: ['pos-orders'] });
      qc.invalidateQueries({ queryKey: ['pos-order', tenantID, v.orderId] });
      qc.invalidateQueries({ queryKey: ['pos-tables'] });
    },
  });
}

/** Manager/admin corrective tool: set an UNSETTLED order's order-level discount in place —
 * the server recomputes the headline totals, so the discount lands on the SAME order before
 * payment (no replacement order, no settling at a stale pre-discount total). Gated
 * server-side on pos.orders.manage, mirroring useEditOrderLine. */
export function useSetOrderDiscount() {
  const tenantID = useTenantID();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ orderId, discountAmount, reason }: { orderId: string; discountAmount: number; reason: string }) =>
      apiClient.patch<{ order?: { total_amount?: number; discount_total?: number } }>(
        `${basePath(tenantID)}/orders/${orderId}/discount`,
        { discount_amount: discountAmount, reason },
      ),
    onSuccess: (_d, v) => {
      qc.invalidateQueries({ queryKey: ['pos-orders'] });
      qc.invalidateQueries({ queryKey: ['pos-order', tenantID, v.orderId] });
    },
  });
}

/** Admin/platform-owner-only corrective tool: move a settled sale's reporting date (e.g. a
 * sale rung up and synced a day late) without touching amounts, payments, or created_at.
 * Gated server-side to the tenant's admin/owner tier — a plain manager cannot call this even
 * though pos.orders.manage is the outer route gate. */
export function useMoveOrderDate() {
  const tenantID = useTenantID();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ orderId, newDate, reason }: { orderId: string; newDate: string; reason: string }) =>
      apiClient.patch(`${basePath(tenantID)}/orders/${orderId}/date`, {
        new_date: newDate, reason,
      }),
    onSuccess: (_d, v) => {
      qc.invalidateQueries({ queryKey: ['pos-orders'] });
      qc.invalidateQueries({ queryKey: ['pos-order', tenantID, v.orderId] });
      qc.invalidateQueries({ queryKey: ['pos-reports'] });
    },
  });
}

/** Admin/manager (pos.orders.manage) correction tool: who served a sale + the customer on
 * file — draft, open, OR completed (never voided/cancelled/refunded, enforced server-side).
 * Never touches totals/lines/discounts/tax/payment — those stay immutable once completed. */
export function useUpdateSaleInfo() {
  const tenantID = useTenantID();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      orderId, servedByUserId, customerName, customerPhone, reason,
    }: {
      orderId: string; servedByUserId?: string; customerName?: string; customerPhone?: string; reason: string;
    }) =>
      apiClient.patch(`${basePath(tenantID)}/orders/${orderId}/sale-info`, {
        served_by_user_id: servedByUserId,
        customer_name: customerName,
        customer_phone: customerPhone,
        reason,
      }),
    onSuccess: (_d, v) => {
      qc.invalidateQueries({ queryKey: ['pos-orders'] });
      qc.invalidateQueries({ queryKey: ['pos-order', tenantID, v.orderId] });
    },
  });
}

export function useMergeTables() {
  const tenantID = useTenantID();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ primaryTableId, secondaryTableId }: { primaryTableId: string; secondaryTableId: string }) =>
      apiClient.post(`${basePath(tenantID)}/tables/merge`, {
        primary_table_id: primaryTableId,
        secondary_table_id: secondaryTableId,
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['pos-tables'] }),
  });
}

export function useUnmergeTables() {
  const tenantID = useTenantID();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ primaryTableId, secondaryTableId, lineIds }: { primaryTableId: string; secondaryTableId: string; lineIds: string[] }) =>
      apiClient.post(`${basePath(tenantID)}/tables/unmerge`, {
        primary_table_id: primaryTableId,
        secondary_table_id: secondaryTableId,
        line_ids: lineIds,
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['pos-tables'] }),
  });
}

// ─── Tenders ────────────────────────────────────────────────────────────────

interface Tender {
  id: string;
  name: string;
  type: string;
  is_active: boolean;
}

export function useTenders() {
  const tenantID = useTenantID();
  const qc = useQueryClient();
  return useQuery({
    queryKey: ['pos-tenders', tenantID],
    // IndexedDB-first: tender types must resolve offline/weak-wifi or checkout dies.
    queryFn: async () => {
      const { cacheFirst } = await import('@/lib/offline/cache-first');
      const { getDataset, datasetCacheOpts } = await import('@/lib/offline/datasets');
      return cacheFirst(datasetCacheOpts(getDataset('pos-tenders'), tenantID, undefined, qc)) as Promise<PaginatedResponse<Tender>>;
    },
    enabled: !!tenantID,
    staleTime: 5 * 60_000,
    networkMode: 'always',
  });
}

// ─── Payments ───────────────────────────────────────────────────────────────

export interface PaymentIntentResult {
  payment_intent_id: string;
  initiate_url: string;
  is_cash: boolean;
  /** The order after this payment, and what it still owes. */
  order_status?: string;
  outstanding?: number;
}

export function useCreatePaymentIntent() {
  const tenantID = useTenantID();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      orderId,
      tenderMethod,
      amount,
      tenderId,
      currency,
      externalRef,
      paymentDueDate,
      creditNotes,
      applyStoreCredit,
      reason,
      approvalToken,
      approvalCode,
      amountTendered,
      paymentLabel,
      roomId,
      idempotencyKey,
    }: {
      orderId: string;
      tenderMethod: string;
      amount: number;
      tenderId?: string;
      currency?: string;
      externalRef?: string; // cashier-entered reference for manual/paybill payments
      paymentDueDate?: string; // credit sale due date (YYYY-MM-DD, from the credit-sale modal)
      creditNotes?: string; // credit sale notes/terms
      applyStoreCredit?: boolean; // net existing store credit into a NEW credit-sale debt
      // Complimentary (no-charge) extras: a mandatory reason, plus ONE of a live manager
      // approval token (PIN/card step-up) or a manager-generated one-time code.
      reason?: string;
      approvalToken?: string;
      approvalCode?: string;
      // Raw cash physically handed over (cash tender only) — e.g. a 2,000 note against a 1,820
      // bill. Only meaningful when greater than `amount`; the server ignores it otherwise. This
      // is what makes "Tendered"/"Change" show up on the printed receipt (see pos-api's
      // cashPaymentData) — without it, the server only ever knows the amount actually applied.
      amountTendered?: number;
      // How the customer paid, for the "other_manual" tender (2 to 40 characters).
      paymentLabel?: string;
      // The occupied room a "room_charge" tender charges. pos-api posts the folio line with the
      // payment and completes the order (see roomChargeIntent in lib/pos/terminal-actions).
      roomId?: string;
      // One Charge to Room confirmation: a retry with the same key returns the first result.
      idempotencyKey?: string;
    }) =>
      apiClient.post<PaymentIntentResult>(`${basePath(tenantID)}/orders/${orderId}/payments/intent`, {
        tenderMethod,
        tenderId: tenderId ?? '00000000-0000-0000-0000-000000000000',
        amount,
        currency: currency ?? 'KES',
        externalRef,
        paymentDueDate,
        creditNotes,
        applyStoreCredit,
        reason,
        approvalToken,
        approvalCode,
        amountTendered,
        paymentLabel,
        roomId,
        idempotencyKey,
      }),
    onSuccess: (_result, variables) => {
      qc.invalidateQueries({ queryKey: ['pos-orders'] });
      // A room charge added a folio line; an open folio screen for that room shows it now.
      if (variables.roomId) invalidateRoomFolio(qc, variables.roomId);
    },
  });
}

export function useRecordPayment() {
  const tenantID = useTenantID();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ orderId, tenderId, amount, currency }: { orderId: string; tenderId: string; amount: number; currency?: string }) =>
      apiClient.post(`${basePath(tenantID)}/orders/${orderId}/payments`, {
        tenderId,
        amount,
        currency: currency ?? 'KES',
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['pos-orders'] });
      invalidateCatalogCaches(qc);
    },
  });
}

// ─── Cash Drawer ────────────────────────────────────────────────────────────

interface CashDrawer {
  id: string;
  status: string;
  starting_cash: number;
  ending_cash: number;
  opened_at: string;
  closed_at?: string;
}

export function useCurrentDrawer() {
  const tenantID = useTenantID();
  const isOnline = useEffectiveOnline();
  return useQuery({
    queryKey: ['pos-drawer-current', tenantID],
    // Offline (incl. cold-start, and weak-wifi "effectively offline"): serve the last-known
    // drawer snapshot so the cashier sees their open drawer instead of a blank/zero state;
    // cache it through on every online read. A network-shaped fetch failure also falls back.
    queryFn: async () => {
      const { getSnapshot, cacheSnapshot } = await import('@/lib/db/pos-db');
      const snap = () => getSnapshot<{ drawer: CashDrawer | null; isOpen: boolean }>(`drawer:${tenantID}`);
      if (!isOnline) {
        const s = await snap();
        if (s !== undefined) return s;
      }
      try {
        const res = await apiClient.get<{ drawer: CashDrawer | null; isOpen: boolean }>(`${basePath(tenantID)}/drawers/current`);
        await cacheSnapshot(`drawer:${tenantID}`, tenantID, res).catch(() => {});
        return res;
      } catch (err) {
        const s = await snap();
        if (s !== undefined) return s;
        throw err;
      }
    },
    enabled: !!tenantID,
    staleTime: 5_000,
    refetchInterval: isOnline ? 30_000 : false,
    networkMode: 'always',
  });
}

// ─── Device Sessions (Shifts) ────────────────────────────────────────────────

interface DeviceSession {
  id: string;
  status: string;
  session_status: string;
  float_amount: number;
  opened_at: string;
  closed_at?: string;
  user_id?: string;
}

interface SessionSummary {
  cash_in_total: number;
  card_total: number;
  mpesa_total: number;
  total_revenue: number;
  order_count: number;
  void_count: number;
  expected_cash: number;
  opening_float: number;
}

export function useCurrentShift() {
  const tenantID = useTenantID();
  return useQuery({
    queryKey: ['pos-session-current', tenantID],
    queryFn: () =>
      apiClient.get<DeviceSession>(`${basePath(tenantID)}/devices/current/sessions/current`),
    enabled: !!tenantID,
    retry: (count, err: any) => err?.response?.status !== 404 && count < 2,
    staleTime: 30_000,
  });
}

export function useShiftSummary() {
  const tenantID = useTenantID();
  return useQuery({
    queryKey: ['pos-session-summary', tenantID],
    queryFn: () =>
      apiClient.get<SessionSummary>(`${basePath(tenantID)}/devices/current/sessions/current/summary`),
    enabled: !!tenantID,
    retry: (count, err: any) => err?.response?.status !== 404 && count < 2,
    staleTime: 30_000,
    refetchInterval: 60_000,
  });
}

export function useOpenShift() {
  const tenantID = useTenantID();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (data: { floatAmount?: number }) =>
      apiClient.post<DeviceSession>(`${basePath(tenantID)}/devices/current/sessions/open`, {
        float_amount: data.floatAmount ?? 0,
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['pos-session-current'] });
      qc.invalidateQueries({ queryKey: ['pos-session-summary'] });
    },
  });
}

export function useCloseShift() {
  const tenantID = useTenantID();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (data: { endingCash?: number }) =>
      apiClient.post<DeviceSession>(`${basePath(tenantID)}/devices/current/sessions/close`, {
        closing_float: data.endingCash ?? 0,
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['pos-session-current'] });
      qc.invalidateQueries({ queryKey: ['pos-session-summary'] });
    },
    onError: (e: any) => {
      // Shift-close guard: the backend blocks closing while the waiter has set-aside items still
      // unclaimed. Surface a clear, actionable message (resolve them in Tables → My Bills).
      const data = e?.response?.data;
      if (e?.response?.status === 409 && data?.code === 'held_items_outstanding') {
        toast.error(`You have ${data.held_count ?? ''} set-aside item(s) to claim or void before closing your shift (Tables → My Bills).`);
      }
    },
  });
}

export function useOpenDrawer() {
  const tenantID = useTenantID();
  const tenantSlug = useTenantSlug();
  const outletID = useOutletID();
  const isOnline = useEffectiveOnline();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (data: { outletId: string; startingCash: number; deviceId?: string }) => {
      const localId = uuidv4();
      const queueOffline = async () => {
        await saveDraftDrawerSession({
          local_id: localId,
          tenant_id: tenantID,
          tenant_slug: tenantSlug,
          outlet_id: data.outletId || outletID,
          starting_cash: data.startingCash,
          opened_at: new Date().toISOString(),
          synced: false,
        });
        return { id: localId, local_id: localId, offline: true };
      };
      if (!isOnline) return queueOffline();
      try {
        return await apiClient.post(`${basePath(tenantID)}/drawers/open`, data, idemHeaders(localId));
      } catch (err) {
        const { isNetworkShapedError } = await import('@/lib/connectivity');
        if (!isNetworkShapedError(err)) throw err;
        toast.info('Network unreachable — drawer opened offline and will sync automatically.');
        return queueOffline();
      }
    },
    networkMode: 'always',
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['pos-drawer-current'] });
      qc.invalidateQueries({ queryKey: ['pos-session-current'] });
    },
  });
}

export function useCloseDrawer() {
  const tenantID = useTenantID();
  const tenantSlug = useTenantSlug();
  const isOnline = useEffectiveOnline();
  const qc = useQueryClient();
  return useMutation({
    // isLocalDrawer = the drawer was opened offline and hasn't synced yet (drawerId is a
    // local uuid). The close is queued against local_drawer_id and applied after the
    // session syncs and resolves a server id.
    // varianceReasonCode: treasury's C6 reason for a counted-cash difference (online close only).
    mutationFn: async ({ drawerId, endingCash, isLocalDrawer = false, varianceReasonCode }: { drawerId: string; endingCash: number; isLocalDrawer?: boolean; varianceReasonCode?: string }) => {
      const queueOffline = async () => {
        await saveDraftDrawerClose({
          server_drawer_id: isLocalDrawer ? undefined : drawerId,
          local_drawer_id: isLocalDrawer ? drawerId : undefined,
          ending_cash: endingCash,
          closed_at: new Date().toISOString(),
          tenant_id: tenantID,
          tenant_slug: tenantSlug,
          synced: false,
        });
        return { offline: true };
      };
      if (!isOnline) return queueOffline();
      try {
        return await apiClient.post(
          `${basePath(tenantID)}/drawers/${drawerId}/close`,
          { endingCash, ...(varianceReasonCode ? { varianceReasonCode } : {}) },
          idemHeaders(`close-${drawerId}`),
        );
      } catch (err) {
        const { isNetworkShapedError } = await import('@/lib/connectivity');
        if (!isNetworkShapedError(err)) throw err;
        toast.info('Network unreachable — drawer close saved offline and will sync automatically.');
        return queueOffline();
      }
    },
    networkMode: 'always',
    onSuccess: () => qc.invalidateQueries({ queryKey: ['pos-drawer-current'] }),
  });
}

export function useDrawerHistory() {
  const tenantID = useTenantID();
  return useQuery({
    queryKey: ['pos-drawer-history', tenantID],
    queryFn: () =>
      apiClient.get<PaginatedResponse<CashDrawer>>(`${basePath(tenantID)}/drawers`),
    enabled: !!tenantID,
    staleTime: 30_000,
  });
}
