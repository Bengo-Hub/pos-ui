'use client';

/**
 * TerminalProvider / useTerminal — the single source of truth for the POS order terminal.
 *
 * This is a MECHANICAL extraction of every piece of state + logic that previously lived inline in
 * `src/app/[orgSlug]/order/page.tsx`. Nothing about the behaviour changes: the same useState/useRef/
 * useMemo/useEffect/useCallback, the same TanStack hooks + mutations and the same handlers — just
 * relocated here and exposed via context so every per-use-case view consumes identical logic instead
 * of re-implementing it.
 *
 * Views read this via `useTerminal()`; the order page wraps the chosen view in `<TerminalProvider>`.
 */

import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { v4 as uuidv4 } from 'uuid';
import { createSearchRunner, useDebouncedCallback, useLatestRef } from '@bengo-hub/shared-ui-lib/search';

import { COURSES, type CourseValue } from '@/components/pos/course-selector';
import { type SelectedCustomer } from '@/components/pos/customer-search';
import type { ModifierGroup } from '@/components/pos/modifier-modal';
import type { ReceiptData } from '@/components/pos/receipt-preview';
import type { OrderLineItem } from '@/components/pos/split-payment-modal';
import { isStockTracked } from '@/components/pos/stock-cell';
import type { CreatedOrder } from '@/components/pos/terminal/inline-payment-bar';
import type { LoyaltyState } from '@/components/retail/LoyaltyPanel';
import { nextLoyaltyAccountId, onLoyaltyMerge } from '@/lib/pos/loyalty-merged';
import { useReceiptAfterSale } from '@/hooks/use-receipt-after-sale';
import { useSubscription } from '@/hooks/use-subscription';
import { useClientCredit } from '@/hooks/useClients';
import { useActiveHappyHours } from '@/hooks/useDiscounts';
import { useKDSStations } from '@/hooks/useKDS';
import { useLoyaltyAccount, useLoyaltyPrograms } from '@/hooks/useLoyalty';
import { usePermissions } from '@/hooks/usePermissions';
import {
    searchMenuItems,
    useAddOrderLines,
    useAssignTable,
    useCategories,
    useCreateOrder,
    offlineOrderLabel,
    useEffectiveOutletID,
    useFullCatalog,
    usePricingTiers,
    useReleaseTable,
    useVoidOrder,
    type CatalogItem, type OrderSubtype,
} from '@/hooks/usePOS';
import { usePOSSettings } from '@/hooks/usePOSSettings';
import { useOutletServiceProfile } from '@/hooks/useServiceJobs';
import { cleanSpecs, emptyJobDraft, jobDraftToMetadata, type JobDraft } from '@/components/jobs/job-draft';
import type { ServiceProfile } from '@/lib/api/service-jobs';
import { useSaleSessions, type SaleSessionControls } from '@/hooks/useSaleSessions';
import { apiClient } from '@/lib/api/client';
import { apiErrorMessage } from '@/lib/api/error-message';
import { isEffectivelyOnline, tableConflictFrom, useEffectiveOnline } from '@/lib/connectivity';
import { pickAlternative, shouldOfferAlternatives, swapLine, type AlternativeItem } from '@/lib/pos/interchangeable';
import { computePairAutoAdd, describeAutoApplyAnnouncement } from '@/lib/pos/auto-apply-discounts';
import { applyRoundOff, computeCartTax } from '@/lib/pos/cart-tax';
import { bogoFreeUnitsForSku, computeHappyHour, type HHLine, type HappyHourResult } from '@/lib/pos/happy-hour';
import { balanceDue, nextStepForOpenOrder, saleSignature, type OpenOrder, type OpenOrderState } from '@/lib/pos/open-order';
import { printKitchenBarTickets } from '@/lib/pos/kitchen-bar-print';
import { chitLabelFor } from '@/lib/kds/board';
import { selectedFromLoyalty, emptyDeliveryInfo, type DeliveryInfo, type SaleSessionSnapshot } from '@/lib/pos/sale-session';
import type { LoyaltyRedeemInfo } from '@/lib/pos/terminal-actions';
import { isFractionalUnit, normalizeQuantity } from '@/lib/pos/units';
import { modifiersTotal, selectedModifierDetails, type SelectedModifierDetail } from '@/lib/pos/modifiers';
import { catalogVariants, findVariantByScanCode, variantLineItem, variantLineName } from '@/lib/pos/variants';
import { looseStock, sellableStock } from '@/lib/pos/stock';
import { P } from '@/lib/rbac/permissions';
import { terminalConfigFor, type TerminalConfig } from '@/lib/use-case-config';
import { formatCurrency } from '@/lib/utils';
import { useSaleSessionsStore } from '@/store/sale-sessions';
import { useAuthStore } from '@/store/auth';
import { useTenantId } from '@/hooks/useTenantId';

// ─── Types ──────────────────────────────────────────────────────────────────

/** A purchasable variant of a catalog item (e.g. "Red / M"). Carried on MenuItem when
 *  the backend catalog list reports has_variants — selecting one shapes the cart line. */
export interface ItemVariant {
  id: string;
  sku: string;
  name: string;
  price: number;
  attributes?: Record<string, string>;
  barcode?: string;
  /** The variant's own on-hand stock (display only; stock never blocks a sale). */
  onHand?: number;
  imageUrl?: string;
}

export interface MenuItem {
  id: string;
  name: string;
  sku: string;
  barcode?: string;         // set for variant cart lines (the chosen variant's scan code)
  description?: string;
  /** Price for the currently-selected pricing profile (already resolved by the terminal). */
  price: number;
  /** All pricing-profile prices keyed by tier code (RETAIL/WHOLESALE/…) from inventory. */
  prices?: Record<string, number>;
  /** True when `price` came from the default tier because the selected profile has no own price. */
  priceIsFallback?: boolean;
  /** False when staff marked the item unavailable (manual 86). Informational on the till: the
   *  item stays sellable and shows an "Unavailable" badge. Never driven by stock levels. */
  isAvailable?: boolean;
  /** Hard selling-price guardrails from inventory; enforced server-side at sale. */
  minSellingPrice?: number;
  maxSellingPrice?: number;
  /** Supplier/purchase cost — ONLY sent by pos-api to managers (pos.catalog.view_cost /
   *  pos.orders.manage). Undefined for cashier terminals. Drives the manager-only cart cost/margin
   *  columns (cost stays masked behind an eye toggle). */
  costPrice?: number;
  category: string;
  brandName?: string;       // ItemBrand name (retail) — for the Brands tab
  brandCode?: string;
  manufacturer?: string;    // shown as subtext on retail item cards
  model?: string;
  hasVariants?: boolean;    // when true, tapping opens the variant picker before adding
  variants?: ItemVariant[];
  image?: string;
  item_type?: string;       // GOODS | SERVICE | RECIPE | VOUCHER
  duration_minutes?: number;
  requiresAgeVerification?: boolean;
  trackSerialNumber?: boolean;
  modifierGroups?: ModifierGroup[];
  /** On-hand stock for the StockBadge / out-of-stock override (retail). Only present
   *  when the backend catalog list projects stock_quantity — see integrator note. */
  stockQuantity?: number;
  /** The loose part of stockQuantity when sealed packs add to it (break_bulk), for the badge. */
  looseQuantity?: number;
  /** Stock unit abbreviation (ml/kg/pc/...) — gates whether the cart qty input accepts a
   *  decimal (see lib/pos/units.ts isFractionalUnit). */
  unit?: string;
  /** Never charged at the till (free accompaniments like ugali, supplies like packaging):
   *  pos-api forces price 0 and the line carries a non_billable metadata flag so the server
   *  zeroes it even if a price sneaks in. Shows the FREE chip. */
  nonBillable?: boolean;
  // ── Per-item tax (enriched by inventory-api from treasury, the source of truth) ──
  // The terminal applies THESE at checkout instead of a flat outlet rate. See computeCartTax.
  taxCodeId?: string;
  taxInclusive?: boolean;   // when true, `price` ALREADY includes the tax — never add on top
  taxRate?: number;         // VAT % for this item (e.g. 16). undefined → no treasury info (legacy fallback)
  netPrice?: number;        // unit price excluding tax (informational)
  taxAmount?: number;       // tax portion of the unit price (informational)
  /** Explicit per-item KDS routing pin (POSCatalogOverride.kds_station_id) — wins over
   *  category_filter/hot-beverage matching in printKitchenBarTickets' client-side router,
   *  mirroring pos-api's resolveStationForLine Priority 1. Undefined = no override. */
  kdsStationId?: string;
}

export interface CartItem extends MenuItem {
  quantity: number;
  selectedModifiers?: Record<string, string[]>;
  selectedModifierDetails?: SelectedModifierDetail[];
  modifierTotal?: number;
  serialNumber?: string;
  notes?: string;
  courseNumber?: CourseValue;
  /** Seat/guest this item belongs to (1-based; 0/undefined = shared/unassigned). Pre-populates split-by-item. */
  seat?: number;
  /** Catalog price before a manual price override (markdown). */
  originalPrice?: number;
  overrideReason?: string;
  /** Sticky per-unit line discount (KES) — base price = price + unitDiscount. Margin edits
   *  recompute the base and re-apply this; price/total edits keep it. Manager-set only. */
  unitDiscount?: number;
  /** True for a line auto-added by a corresponding-pair BOGO deal (the free "get" item, e.g. the
   *  Small pizza paired to a bought Large). Its quantity is kept in lockstep with the triggering
   *  buy line and it's priced to free by the happy-hour discount — the cashier never adds it. */
  promoFree?: boolean;
  /** Services job line spec sheet (size, material, vehicle reg...) keyed by the profile spec fields. */
  jobSpecs?: Record<string, string>;
  /** Set when this line was sold in place of another item (C37): the item the customer asked for. */
  substitutedFor?: { item_id: string; name: string };
}

export type DisplayMode = 'card' | 'list' | 'image_grid';

interface CategoryEntry {
  name: string;
  [k: string]: unknown;
}

export interface TerminalContextValue {
  // ── identity / config ──
  orgSlug: string;
  cfg: TerminalConfig;
  isHospitality: boolean;
  isAddToBill: boolean;
  user: ReturnType<typeof useAuthStore.getState>['user'];
  outlet: ReturnType<typeof useAuthStore.getState>['outlet'];
  can: (perm: string) => boolean;
  taxRate: number;

  // ── refs ──
  scanInputRef: React.RefObject<HTMLInputElement | null>;

  // ── catalog / browsing ──
  activeCategory: string;
  searchQuery: string;
  displayMode: DisplayMode;
  setDisplayMode: (m: DisplayMode) => void;
  // Browse by Category or Brand (Brands apply to retail only — gated by cfg.showBrandGrid).
  pickerMode: 'category' | 'brand';
  setPickerMode: (m: 'category' | 'brand') => void;
  activeBrand: string;
  brands: CategoryEntry[];
  handleBrandChange: (b: string) => void;
  page: number;
  setPage: React.Dispatch<React.SetStateAction<number>>;
  PAGE_SIZE: number;
  totalItems: number;
  totalPages: number;
  menuLoading: boolean;
  /** Why the grid is empty when the products could not be loaded; null when the list is right. */
  menuUnavailable: 'failed' | 'offline' | null;
  retryMenu: () => void;
  menuItems: MenuItem[];
  filteredItems: MenuItem[];
  categories: CategoryEntry[];
  handleCategoryChange: (cat: string) => void;
  handleSearchChange: (q: string) => void;
  handleSearchKeyDown: (e: React.KeyboardEvent<HTMLInputElement>) => void;

  // ── cart ──
  cart: CartItem[];
  cartItemCount: number;
  subtotal: number;
  tax: number;
  /** Tax embedded inside tax-inclusive lines (already part of subtotal/total) — for display only. */
  inclusiveTax: number;
  loyaltyDiscount: number;
  /** Auto-applied happy-hour discount total (already subtracted from `total`). */
  happyHourDiscount: number;
  /** Full happy-hour breakdown incl. per-SKU deal labels, for per-line badges. */
  happyHour: HappyHourResult;
  total: number;
  // Manual order-level discount
  manualDiscount: number;
  discountReason: string;
  discountOpen: boolean;
  setDiscountOpen: (v: boolean) => void;
  applyDiscount: (amount: number, reason: string, promotionId?: string) => void;
  // Manager quick-edit order adjustments (QA req 4): order-level tax + additional charges.
  orderTax: number;
  orderTaxOpen: boolean;
  setOrderTaxOpen: (v: boolean) => void;
  applyOrderTax: (amount: number) => void;
  charges: Record<string, number>;
  chargesTotal: number;
  chargesOpen: boolean;
  setChargesOpen: (v: boolean) => void;
  applyCharges: (charges: Record<string, number>) => void;
  /** Ceiling round-off so the payable is a whole number: total = raw + roundOff. */
  roundOff: number;
  pendingApprovalAction: string | null;
  setPendingApprovalAction: (v: string | null) => void;
  confirmApproval: (approval: { approvalToken?: string; code?: string }) => void;
  /** Dismiss the approval dialog WITHOUT approving — settles any pending createOrderAsync()
   *  caller with null so it stops waiting (e.g. the tender-confirm spinner clears). */
  cancelApproval: () => void;
  // Per-line price override
  priceEditIndex: number | null;
  setPriceEditIndex: (i: number | null) => void;
  setLinePrice: (index: number, newPrice: number, reason: string) => void;
  /** Set/replace the line's sticky per-unit discount (KES); 0 clears it. Keeps the base price. */
  setLineDiscount: (index: number, unitDiscount: number) => void;
  addItemToCart: (item: MenuItem, mods?: Record<string, string[]>, qty?: number, serialNumber?: string) => void;
  handleItemTap: (item: MenuItem) => void;
  proceedWithItem: (item: MenuItem) => void;
  handleScaleAddToCart: (weightGrams: number) => void;
  updateQuantity: (index: number, delta: number) => void;
  setLineQuantity: (index: number, qty: number) => void;
  incrementCartLine: (index: number) => void;
  removeFromCart: (index: number) => void;
  clearCart: () => void;
  /** Same-SKU BOGO free units earned for a cart line at its current PAID quantity (0 for
   *  non-BOGO items and cross-item deals). The cart shows the effective qty (paid + this) with a
   *  "N free" tag so the free unit is visible, not just implied. */
  bogoFreeFor: (item: CartItem) => number;
  updateCourse: (index: number, course: CourseValue) => void;
  setItemSeat: (index: number, seat: number) => void;

  // ── pricing profile ──
  pricingProfile: string;
  pricingTiers: Array<{ code: string; name: string; is_default?: boolean }>;
  repricing: boolean;
  repriceCart: (profile: string) => Promise<void>;

  // ── loyalty / scale ──
  loyaltyState: LoyaltyState | null;
  setLoyaltyState: (s: LoyaltyState | null) => void;
  /** Remount key for the customer/loyalty panel — bumps on clearCart so the customer resets to Walk-in. */
  customerResetSeq: number;
  scaleDeviceId: string;
  /** Attached customer's usable stored credit (KES, always >= 0; 0 when none/no customer). */
  customerCreditAvailable: number;
  /** Attached customer's live loyalty account + program terms, for the "Redeem Points" settlement
   *  tender. Null when no customer is attached, they have no loyalty account, or no program is active. */
  loyaltyRedeemInfo: LoyaltyRedeemInfo | null;

  // ── order type / table ──
  orderSubtype: OrderSubtype | null;
  setOrderSubtype: (s: OrderSubtype | null) => void;
  deliveryInfo: DeliveryInfo;
  setDeliveryInfo: (v: DeliveryInfo) => void;
  /** Outlet the order is rung up at (the delivery pickup point). */
  orderOutletID: string;
  tableId: string;
  tableName: string;

  // ── admin/manager backdate-at-entry ── "YYYY-MM-DD", blank = today. Gated in the UI on
  // pos.orders.manage (see SaleDateButton); the server re-checks the same permission.
  saleDate: string;
  setSaleDate: (d: string) => void;

  // ── add-to-bill ──
  billOrderTotal: number;

  // ── place order / park / resume ──
  handlePlaceOrder: () => void;
  handlePark: (opts?: { onDone?: () => void }) => void;
  handleResumeParked: (order: any) => void;
  createOrderAsync: () => Promise<CreatedOrder | null>;
  handleInlineSettled: (ord: CreatedOrder, opts?: { unpaid?: boolean }) => void;
  handleInlineSplit: (ord: CreatedOrder) => void;
  /** Collect what an order still owes, in the payment modal. */
  handleBalanceDue: (ord: CreatedOrder, due: number) => void;
  /** Start a new sale, telling the cashier when an unpaid order stays behind in Drafts. */
  cancelSale: () => void;
  createOrderPending: boolean;
  addOrderLinesPending: boolean;

  // ── courses (hospitality) ──
  currentOrderId: string;
  currentOrderNumber: string;
  currentOrderCourses: CourseValue[];
  firedCourses: number;
  firingCourse: number | null;
  handleFireCourse: (course: number) => Promise<void>;

  // ── payment / modals ──
  paymentOpen: boolean;
  setPaymentOpen: (v: boolean) => void;
  currentOrderLines: OrderLineItem[];
  /** Refetch the current order's lines (fresh server line ids) after they changed server-side. */
  refreshCurrentOrderLines: () => Promise<void>;
  resumeTotal: number | null;
  setResumeTotal: (v: number | null) => void;
  handlePaymentConfirmed: (settled?: CreatedOrder) => Promise<void>;

  expenseOpen: boolean;
  setExpenseOpen: (v: boolean) => void;
  recentOpen: boolean;
  setRecentOpen: (v: boolean) => void;
  registerOpen: boolean;
  setRegisterOpen: (v: boolean) => void;
  sellReturnOpen: boolean;
  setSellReturnOpen: (v: boolean) => void;
  calcOpen: boolean;
  setCalcOpen: React.Dispatch<React.SetStateAction<boolean>>;
  cartOpen: boolean;
  setCartOpen: (v: boolean) => void;
  parkedOpen: boolean;
  setParkedOpen: (v: boolean) => void;
  /** Hospitality Parked Items (set-aside/upsell) panel. */
  heldItemsOpen: boolean;
  setHeldItemsOpen: (v: boolean) => void;

  modifierItem: MenuItem | null;
  setModifierItem: (i: MenuItem | null) => void;

  variantItem: MenuItem | null;
  setVariantItem: (i: MenuItem | null) => void;
  handleVariantChosen: (item: MenuItem, variant: ItemVariant, qty?: number) => void;

  voidOpen: boolean;
  setVoidOpen: (v: boolean) => void;
  voidOrderMutateAsync: ReturnType<typeof useVoidOrder>['mutateAsync'];
  setCurrentOrderId: (v: string) => void;
  setCurrentOrderNumber: (v: string) => void;

  receiptData: ReceiptData | null;
  receiptOpen: boolean;
  setReceiptOpen: (v: boolean) => void;
  setReceiptData: (v: ReceiptData | null) => void;
  /** Order id the open receipt belongs to (ESC/POS silent print needs it; ReceiptData lacks it). */
  receiptOrderId: string;

  orderPlacedOpen: boolean;
  setOrderPlacedOpen: (v: boolean) => void;
  orderPlacedId: string;
  orderPlacedNumber: string;

  pendingOverride: MenuItem | null;
  setPendingOverride: (i: MenuItem | null) => void;
  /** Marks an item's out-of-stock override as approved for the rest of this order, so further
   *  qty bumps on the SAME cart line (stepper/typed qty) don't re-prompt for manager PIN — only
   *  the initial add did. Self-clears once the item's qty drops back to 0 (see handleItemTap). */
  markOversoldApproved: (itemId: string) => void;

  serialPrompt: { item: MenuItem; callback: (sn: string) => void } | null;
  setSerialPrompt: (v: { item: MenuItem; callback: (sn: string) => void } | null) => void;
  serialInput: string;
  setSerialInput: (v: string) => void;

  agePrompt: { item: MenuItem; callback: () => void } | null;
  setAgePrompt: (v: { item: MenuItem; callback: () => void } | null) => void;

  posSettings: ReturnType<typeof usePOSSettings>['data'];
  /** Whether a completed sale should log this operator out (shared-terminal policy + role). */
  autoLogoutAfterSale: boolean;
  /** Close the after-payment receipt; also logs out when autoLogoutAfterSale (shared terminal). */
  handleReceiptClose: () => void;

  // ── multi-cart sale sessions (retail only — cfg.multiCart) ──
  /** Open Sale tabs + controls (new/switch/close/finalize/clearAll). Inert when !cfg.multiCart. */
  saleSessions: SaleSessionControls;
  /** Customer to seed the LoyaltyPanel with for the active tab (reflects the tab's attached customer). */
  initialSelectedCustomer: SelectedCustomer | null;

  // ── services job orders (printing, garage, laundry, tailoring) ──
  /** The outlet's service profile when its workflow is a job order, else null. */
  jobProfile: ServiceProfile | null;
  jobDepositPercent: number;
  jobDraft: JobDraft;
  setJobDraft: (d: JobDraft) => void;
  setLineJobSpecs: (index: number, specs: Record<string, string>) => void;
  /** The job just created at reception (drives the job-created dialog), null when closed. */
  jobCreated: JobCreatedInfo | null;
  setJobCreated: (v: JobCreatedInfo | null) => void;
}

export interface JobCreatedInfo {
  orderId: string;
  orderNumber: string;
  total: number;
}

const TerminalContext = createContext<TerminalContextValue | null>(null);

export function useTerminal(): TerminalContextValue {
  const ctx = useContext(TerminalContext);
  if (!ctx) throw new Error('useTerminal must be used within a <TerminalProvider>');
  return ctx;
}

// ─── Provider ─────────────────────────────────────────────────────────────────

/**
 * Map server order lines (ent JSON, `edges.lines`) → the split modal's OrderLineItem shape.
 * Soft-voided / set-aside lines are dropped (no longer payable). Per-line operations
 * (set-aside / replace) REQUIRE the server's POSOrderLine ids — cart items carry catalog ids,
 * which those endpoints 404 on, so server lines are always preferred when available.
 */
function mapServerLines(lines: any[]): OrderLineItem[] {
  return (lines ?? [])
    .filter((l) => l.voided_qty == null)
    .map((l) => ({
      id: l.id,
      name: l.name ?? l.item_name ?? l.sku ?? 'Item',
      quantity: l.quantity ?? 1,
      unitPrice: l.unit_price ?? 0,
      totalPrice: l.total_price ?? (l.unit_price ?? 0) * (l.quantity ?? 1),
      seat: l.metadata?.seat,
    }));
}

/**
 * Resolve a scanned/typed code to a catalog item by exact SKU **or barcode** (case-insensitive).
 * A real EAN/UPC almost never equals the SKU, so matching SKU only (the old behaviour) meant a
 * barcode scan added nothing to the cart. Shared by both the global hardware-scanner handler and
 * the search-box Enter handler so scan-to-cart behaves identically wherever the code is entered.
 */
function findByScanCode<T extends { sku?: string; barcode?: string | null }>(
  items: T[],
  raw: string,
): T | undefined {
  const code = raw.trim().toLowerCase();
  if (!code) return undefined;
  return items.find(
    (m) => (m.sku ?? '').toLowerCase() === code || (m.barcode ?? '').toLowerCase() === code,
  );
}

export function TerminalProvider({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const params = useParams();
  const searchParams = useSearchParams();
  const orgSlug = (params?.orgSlug as string) || '';
  const user = useAuthStore((s) => s.user);
  // The tenant the page names (a platform owner works in the viewed tenant, not their own).
  const pageTenantId = useTenantId() ?? '';
  const outlet = useAuthStore((s) => s.outlet);
  // The outlet ORDERS post against — follows the HQ drill-down switcher (selectedOutletId),
  // falling back to the session's home outlet. Must match the outlet the catalog is scoped
  // to, or an HQ admin ringing up for another branch would book the sale (and deduct stock)
  // against their own home outlet.
  const effectiveOutletID = useEffectiveOutletID();
  const orderOutletID = effectiveOutletID || outlet?.id || '';
  // Terminal adapts to the outlet use_case (display mode, scan-first, pricing profile, courses…).
  const cfg = terminalConfigFor(outlet?.use_case);
  // Use-case gates for the KDS/loyalty background fetches below, mirroring pos-api's own
  // RequireUseCase route gates exactly (hospitality/quick_service for KDS; retail/services
  // for loyalty) so a mismatched outlet never even attempts a call it's guaranteed
  // to be rejected on.
  const kdsUseCaseOk = cfg.profile === 'hospitality' || cfg.profile === 'quick_service';
  const loyaltyUseCaseOk = cfg.profile === 'retail' || cfg.profile === 'services';
  const { hasFeature } = useSubscription();
  const scanInputRef = useRef<HTMLInputElement>(null);
  // Retail: focus the scan field on load for fast keyboard-first checkout.
  useEffect(() => {
    if (cfg.barcodeFirst) scanInputRef.current?.focus();
  }, [cfg.barcodeFirst]);
  // Retail loyalty panel (customer lookup + points redemption) — absorbed from /retail into the
  // adaptive terminal; its redeemDiscount applies as an order discount and posts the customer.
  const [loyaltyState, setLoyaltyState] = useState<LoyaltyState | null>(null);
  // pos-api merged this customer's duplicate loyalty accounts while the sale was open: a redeem
  // answered 409 loyalty_account_merged (see useLoyalty). Switch the attached customer to the
  // surviving account so its balance reloads and the cashier only presses redeem again.
  useEffect(() => onLoyaltyMerge((merged) => {
    setLoyaltyState((s) => {
      const next = s ? nextLoyaltyAccountId(s.accountId, merged) : null;
      return s && next ? { ...s, accountId: next } : s;
    });
  }), []);
  // Stored-credit tender: the attached customer's treasury store_credit_balance (money the
  // BUSINESS owes the CUSTOMER, e.g. from a return issued as store credit) — tracked
  // independently of balance_due (which is always >= 0 post-Phase-B; the old "-balance_due"
  // convention this replaced silently zeroed out for any credit granted through the current,
  // correct refund_channel=store_credit path). Reuses the same cached query CustomerSearch
  // already primes when the cashier picks the customer, so this rarely fires a second request.
  const { data: customerCredit } = useClientCredit(loyaltyState?.accountId);
  const customerCreditAvailable = Math.max(0, parseFloat(customerCredit?.store_credit_balance || '0') || 0);
  // "Redeem Points" settlement tender: the attached customer's live points balance, resolved here
  // so InlinePaymentBar, POSPaymentModal and SplitPaymentModal all gate/settle against the same
  // numbers (paired with `loyaltyPrograms` below for redeem_rate/min_redeem_points).
  const { data: loyaltyAccountData } = useLoyaltyAccount(loyaltyState?.accountId || '');
  // Bumped by clearCart to remount the LoyaltyPanel (whose picker selection is component-local),
  // resetting the attached customer back to the Walk-in default after every completed sale.
  const [customerResetSeq, setCustomerResetSeq] = useState(0);
  // Retail hardware scale (gated on cfg.showScale + a configured pos_scale_device_id), read from
  // this browser's settings whenever the scale applies.
  const scaleDeviceId = useMemo(
    () => (cfg.showScale && typeof window !== 'undefined' ? localStorage.getItem('pos_scale_device_id') ?? '' : ''),
    [cfg.showScale],
  );
  // Out-of-stock add interception → manager PIN override (retail, gated on cfg.managerOverride).
  const [pendingOverride, setPendingOverride] = useState<MenuItem | null>(null);
  // Item ids approved for oversell this order — checked (alongside inCartQty > 0, so a removed-
  // then-re-added item still re-prompts) by handleItemTap/incrementCartLine/setLineQuantity to
  // avoid re-asking for the manager PIN on every subsequent qty change of an already-approved line.
  const [oversoldApprovedIds, setOversoldApprovedIds] = useState<Set<string>>(new Set());
  const markOversoldApproved = useCallback((itemId: string) => {
    setOversoldApprovedIds((prev) => new Set(prev).add(itemId));
  }, []);
  const { can, isSuperuser } = usePermissions();
  const { data: posSettings } = usePOSSettings();
  // Legacy-fallback VAT for lines with NO inventory/treasury tax info. Mirrors pos-api's
  // outletFallbackTaxRate: VAT disabled in POS settings → 0 (server charges nothing, so the till
  // preview must match); otherwise the configured rate. Per-item treasury tax always wins.
  const taxRate = (posSettings?.vat_enabled === false ? 0 : (posSettings?.vat_rate ?? 0)) / 100;
  // Live KDS stations — drive per-station ticket routing/printing (same category_filter routing the
  // kitchen displays use), so a ticket prints on the printer of the station it was routed to. Only
  // fetched for outlets whose use-case can reach pos-api's /kds/stations route (see kdsUseCaseOk
  // above). Deliberately NOT plan-gated: stations route chits on every plan, only the live KDS
  // display needs the "kds" feature. Gating this made Starter tenants print bar items in the kitchen.
  const { data: kdsStationsData } = useKDSStations(kdsUseCaseOk);
  // Active loyalty program — used to tell the cashier how many points the customer just earned,
  // and (paired with loyaltyAccountData above) to gate/settle the "Redeem Points" tender. Loyalty
  // is deliberately a retail/services concept (see loyaltyUseCaseOk above) — hospitality/
  // quick_service outlets settle per table/bill, not customer loyalty balances.
  const { data: loyaltyPrograms } = useLoyaltyPrograms(loyaltyUseCaseOk && hasFeature('loyalty_program'));
  const loyaltyRedeemInfo: LoyaltyRedeemInfo | null = loyaltyAccountData?.account && loyaltyPrograms?.[0]
    ? {
        accountId: loyaltyAccountData.account.id,
        pointsBalance: loyaltyAccountData.account.points_balance,
        redeemRate: loyaltyPrograms[0].redeem_rate,
        minRedeemPoints: loyaltyPrograms[0].min_redeem_points,
      }
    : null;

  // Phase 1b: in hospitality/quick_service/hotel, cashiers settle from the orders list — waiters create
  // orders from tables. A non-superuser cashier landing on /order directly is redirected to /orders.
  // Use the normalized profile so aliases like "hotel"/"bar"/"cafe"/"restaurant" are covered too.
  // The hospitality-cashier terminal surface is now configurable (cashier_terminal_surface):
  // 'full_till' (default) lets the cashier ring sales AT the terminal, so only redirect them to
  // the Orders/bills list when the outlet is explicitly set to 'bills_only'. Quick-service always
  // keeps the terminal (no table service) — never redirected regardless of the setting.
  const cashierTerminalSurface = posSettings?.cashier_terminal_surface ?? 'full_till';
  useEffect(() => {
    const roles = user?.roles ?? [];
    if (!isSuperuser && roles.includes('cashier') && cfg.profile === 'hospitality' && cashierTerminalSurface === 'bills_only') {
      router.replace(`/${orgSlug}/orders`);
    }
  }, [user, cfg.profile, isSuperuser, orgSlug, router, cashierTerminalSurface]);

  // Shared-terminal auto-logout after a completed sale (auto_logout_after_sale policy). Applies to
  // operational floor staff (cashier/waiter/floor roles) but NEVER managers/admins/HQ, who stay
  // signed in for oversight. Consumed by OrderPlacedDialog (dine-in) and the post-payment flow.
  // Reuses pos.sessions.manage — the same manager-tier boundary start-shift-gate.tsx already
  // established — instead of a second hardcoded role-name list (frontend-only UX, no backend
  // counterpart to stay in sync with, so this is a safe permission-code conversion).
  const autoLogoutAfterSale = useMemo(() => {
    if (!posSettings?.auto_logout_after_sale) return false;
    if (isSuperuser || can(P.SESSIONS_MANAGE)) return false;
    return true;
  }, [posSettings?.auto_logout_after_sale, isSuperuser, can]);
  const [activeCategory, setActiveCategory] = useState('All');
  const [pickerMode, setPickerModeState] = useState<'category' | 'brand'>('category');
  const [activeBrand, setActiveBrand] = useState('All');
  const [searchQuery, setSearchQuery] = useState('');
  const [cart, setCart] = useState<CartItem[]>([]);
  // Live happy-hour/BOGO promotions — used to alert the waiter/cashier at the moment a covered
  // item is added, e.g. "Add 1 more Burger to unlock Buy 1 Get 1 Free" (see addItemToCart).
  const { data: activeHappyHours = [] } = useActiveHappyHours();
  // Pricing profile (Retail/Wholesale) — switching it re-prices the cart via inventory tier prices.
  const [pricingProfile, setPricingProfile] = useState<string>('');
  const [repricing, setRepricing] = useState(false);
  const [expenseOpen, setExpenseOpen] = useState(false);
  // GoDigital toolbar modals (open in-place instead of navigating away from the terminal).
  const [recentOpen, setRecentOpen] = useState(false);
  const [registerOpen, setRegisterOpen] = useState(false);
  const [sellReturnOpen, setSellReturnOpen] = useState(false);
  const [calcOpen, setCalcOpen] = useState(false);
  // Mobile-only: the cart renders as a slide-up bottom sheet (toggled by the
  // sticky bar). On lg+ it is always a static side panel and this flag is unused.
  const [cartOpen, setCartOpen] = useState(false);
  // Keeps the latest handlePlaceOrder for the keyboard-checkout listener (avoids stale closure).
  const placeOrderRef = useRef<() => void>(() => {});
  const [displayMode, setDisplayMode] = useState<DisplayMode>(() => cfg.defaultDisplayMode);
  const [page, setPage] = useState(1);
  const PAGE_SIZE = 50;

  // Table context from URL (set by tables page: /order?table_id=...&table_name=...)
  const tableId = searchParams.get('table_id') ?? '';
  const tableName = searchParams.get('table_name') ?? '';

  // Add-to-bill mode params
  const mode = searchParams.get('mode') ?? '';
  const billOrderId = searchParams.get('order_id') ?? '';
  const billOrderTotal = parseFloat(searchParams.get('order_total') ?? '0');
  const coversParam = parseInt(searchParams.get('covers') ?? '1', 10);
  const isAddToBill = mode === 'add_to_bill';

  // Order subtype — pre-select dine_in when arriving from table selection
  const [orderSubtype, setOrderSubtype] = useState<OrderSubtype | null>(
    tableId ? 'dine_in' : null
  );

  // Admin/manager backdate-at-entry. Resets to blank (today) after every successful order
  // creation so it never silently carries over to the next, unrelated sale.
  const [saleDate, setSaleDate] = useState('');

  // Delivery dropoff details — captured for delivery orders so a logistics rider can be dispatched.
  const [deliveryInfo, setDeliveryInfo] = useState<DeliveryInfo>(emptyDeliveryInfo());

  // Modifier modal
  const [modifierItem, setModifierItem] = useState<MenuItem | null>(null);

  // Variant picker modal (opens before modifiers/add when an item has variants)
  const [variantItem, setVariantItem] = useState<MenuItem | null>(null);

  // Payment modal
  const [paymentOpen, setPaymentOpen] = useState(false);
  const [currentOrderId, setCurrentOrderId] = useState('');
  const [currentOrderNumber, setCurrentOrderNumber] = useState('');
  const [currentOrderLines, setCurrentOrderLines] = useState<OrderLineItem[]>([]);

  // Parked sales (suspend/resume): a parked sale is persisted as a draft order; resuming opens its
  // payment modal, using resumeTotal to override the (now-empty) cart total.
  const [parkedOpen, setParkedOpen] = useState(false);
  const [heldItemsOpen, setHeldItemsOpen] = useState(false);
  const [resumeTotal, setResumeTotal] = useState<number | null>(null);

  // Void order modal
  const [voidOpen, setVoidOpen] = useState(false);
  const voidOrder = useVoidOrder();
  const assignTable = useAssignTable();
  const releaseTable = useReleaseTable();

  // Receipt — the fetch/open/eTIMS-merge flow lives in the shared useReceiptAfterSale hook so
  // Add Sale, Tables, Layaway and Returns raise the identical receipt instead of re-implementing it.
  const {
    receiptData, receiptOpen, receiptOrderId,
    showReceiptForOrder, closeReceipt, setReceiptData, setReceiptOpen,
  } = useReceiptAfterSale(pageTenantId, user?.fullName || user?.email);

  // Order placed dialog (dine-in + add-to-bill success)
  const [orderPlacedOpen, setOrderPlacedOpen] = useState(false);
  const [orderPlacedId, setOrderPlacedId] = useState('');
  const [orderPlacedNumber, setOrderPlacedNumber] = useState('');

  // Course management (hospitality only)
  const isHospitality = ['hospitality', 'quick_service', 'hotel'].includes((outlet?.use_case ?? '').toLowerCase());
  // Retail/services tills book plain counter sales as 'retail' (displayed "Walk-in") —
  // never the server's 'dine_in' default, which is a hospitality/quick-service concept.
  // A job-workflow services outlet (printing, garage, laundry, tailoring) books every sale as a
  // job order: it opens with production-board tickets and is paid at collection.
  const outletServiceProfile = useOutletServiceProfile();
  const jobProfile = outletServiceProfile.isJobWorkflow ? outletServiceProfile.profile : null;
  const defaultOrderSubtype: OrderSubtype | undefined = jobProfile
    ? 'service_job'
    : isHospitality ? undefined : 'retail';
  const [jobDraft, setJobDraft] = useState<JobDraft>(emptyJobDraft);
  const [jobCreated, setJobCreated] = useState<JobCreatedInfo | null>(null);
  const [currentOrderCourses, setCurrentOrderCourses] = useState<CourseValue[]>([]);
  const [firedCourses, setFiredCourses] = useState(0);
  const [firingCourse, setFiringCourse] = useState<number | null>(null);

  // Serial number prompt
  const [serialPrompt, setSerialPrompt] = useState<{ item: MenuItem; callback: (sn: string) => void } | null>(null);
  const [serialInput, setSerialInput] = useState('');

  // Age verification prompt
  const [agePrompt, setAgePrompt] = useState<{ item: MenuItem; callback: () => void } | null>(null);

  // Barcode scanner buffer (global keydown listener — fires when no input focused)
  const [barcodeBuffer, setBarcodeBuffer] = useState('');

  // Reset to page 1 when search/category/brand changes
  const handleCategoryChange = (cat: string) => { setActiveCategory(cat); setPage(1); };
  const handleSearchChange = (q: string) => {
    setSearchQuery(q);
    // A direct item search should not remain constrained by the previously browsed
    // category or brand; otherwise a valid item in another category appears missing.
    if (q.trim()) {
      setActiveCategory('All');
      setActiveBrand('All');
    }
    setPage(1);
  };
  const handleBrandChange = (b: string) => { setActiveBrand(b); setPage(1); };
  // Switching Category↔Brand resets the other axis so the two never compound.
  const setPickerMode = (m: 'category' | 'brand') => {
    setPickerModeState(m); setActiveCategory('All'); setActiveBrand('All'); setPage(1);
  };

  // Cache-first FULL catalog (IndexedDB-seeded, revalidated + written through on every
  // fetch). Category / search / brand / pagination are all resolved CLIENT-SIDE over the
  // complete set below — so filters never operate on a single paginated page.
  const { data: catalogItems, isLoading: menuLoading, isError: menuFailed, refetch: reloadMenu } = useFullCatalog();
  const [remoteSearchItems, setRemoteSearchItems] = useState<CatalogItem[]>([]);
  const [remoteSearchFailed, setRemoteSearchFailed] = useState(false);
  const tenantID = pageTenantId;

  // The normal path is instant client-side search over the full catalog. A stale or partial
  // offline catalog must not make a valid inventory item look nonexistent, so query the POS API
  // when the local catalog has no match. This is deliberately debounced and only runs on a local
  // miss, avoiding a request per keystroke for terminals with a complete cache. Each remote
  // search aborts the one before it, so a slow older reply never replaces newer results.
  const remoteScopeRef = useLatestRef({ tenantID, orderOutletID });
  const remoteRunner = useMemo(
    () => createSearchRunner<CatalogItem[]>(() => (query, { signal }) =>
      searchMenuItems(remoteScopeRef.current.tenantID, remoteScopeRef.current.orderOutletID, query, 50, signal)),
    [remoteScopeRef],
  );
  const runRemoteSearch = useDebouncedCallback((query: string) => {
    void remoteRunner.run(query).then((outcome) => {
      if (outcome.status === 'stale') return;
      setRemoteSearchItems(outcome.status === 'ok' ? outcome.value : []);
      setRemoteSearchFailed(outcome.status === 'error');
    });
  });
  useEffect(() => () => remoteRunner.cancel(), [remoteRunner]);

  useEffect(() => {
    const stopRemoteSearch = () => {
      runRemoteSearch.cancel();
      remoteRunner.cancel();
      setRemoteSearchItems([]);
      setRemoteSearchFailed(false);
    };
    const query = searchQuery.trim();
    if (!query) {
      stopRemoteSearch();
      return;
    }
    const localItems = catalogItems ?? [];
    const normalized = query.toLowerCase();
    const hasLocalMatch = localItems.some((item) =>
      item.name.toLowerCase().includes(normalized) ||
      item.sku.toLowerCase().includes(normalized) ||
      (item.barcode ?? '').toLowerCase().includes(normalized),
    );
    if (hasLocalMatch || !tenantID) {
      stopRemoteSearch();
      return;
    }
    runRemoteSearch(query);
  }, [catalogItems, orderOutletID, searchQuery, tenantID, runRemoteSearch, remoteRunner]);

  const createOrder = useCreateOrder();
  // Set true when the cashier confirms the age prompt for an age-restricted item;
  // sent with the order so the backend age gate passes. Reset when the cart clears.
  const ageVerifiedRef = useRef(false);
  // Manual order-level discount (KES amount) + reason; an over-limit discount
  // triggers a manager step-up (handled in handlePlaceOrder on a 422).
  const [manualDiscount, setManualDiscountState] = useState(0);
  const [orderTax, setOrderTax] = useState(0);
  const [orderTaxOpen, setOrderTaxOpen] = useState(false);
  const [charges, setCharges] = useState<Record<string, number>>({});
  const [chargesOpen, setChargesOpen] = useState(false);
  const [discountReason, setDiscountReason] = useState('');
  const [discountPromotionId, setDiscountPromotionId] = useState<string | undefined>(undefined);
  const [discountOpen, setDiscountOpen] = useState(false);
  // Action a manager must approve (order.discount_override | price.override), set
  // from the backend's 422; null = no pending approval.
  const [pendingApprovalAction, setPendingApprovalAction] = useState<string | null>(null);
  const [priceEditIndex, setPriceEditIndex] = useState<number | null>(null);
  // Holds the latest retryable place(token) so the approval dialog can resubmit.
  const placeWithDiscountApprovalRef = useRef<((approval?: { approvalToken?: string; code?: string }) => void) | null>(null);
  // 2026-07-27: the inline/GoDigital payment bar's createOrderAsync() is a second, separate
  // order-creation path (used by every tender — Cash, Card, Credit, etc. — via ensureOrder()).
  // It used to have NO approval-required (422) handling at all, leaving the cashier stuck on
  // the tender-confirm screen with nothing but a toast. This resolver lets createOrderAsync's
  // caller keep AWAITing the same promise while confirmApproval (below) retries the create
  // call with the manager's token/code and resolves it once an order is actually produced.
  const pendingCreateOrderResolveRef = useRef<((order: CreatedOrder | null) => void) | null>(null);
  const addOrderLines = useAddOrderLines();
  // One key per sale attempt (client_reference + Idempotency-Key), kept until the cart is cleared
  // and saved in the sale-session snapshot, so a retry, a second tap or a reload mid-request
  // re-sends the SAME key and pos-api returns the bill it already made instead of a duplicate
  // (urban-loft 003390/003392). Rotated after a definite refusal so a corrected resend is new.
  const saleAttemptKeyRef = useRef('');
  const saleAttemptKey = () => {
    if (!saleAttemptKeyRef.current) saleAttemptKeyRef.current = uuidv4();
    return saleAttemptKeyRef.current;
  };
  // The unpaid order already made for this cart (lib/pos/open-order.ts). When a payment is closed,
  // declined or falls short, the next attempt charges this order instead of making another one.
  // The ref is read inside async steps; the state is what makes the Sale tab autosave run.
  const [openOrder, setOpenOrder] = useState<OpenOrder | null>(null);
  const openOrderRef = useRef<OpenOrder | null>(null);
  const rememberOpenOrder = useCallback((order: OpenOrder | null) => {
    openOrderRef.current = order;
    setOpenOrder(order);
  }, []);
  // True while an order is being looked up or created, so a second tap cannot start another.
  const orderStepRef = useRef(false);

  // ─── Multi-cart Sale sessions (retail only) ───────────────────────────────
  // Several customers rung up in parallel (a slow M-Pesa payer parked on their own tab). One active
  // cart lives in this provider; the sessions layer snapshots/swaps ALL editable order state around
  // it and autosaves each tab so a reload/crash restores every in-progress cart. Inert when
  // !cfg.multiCart, so the classic single-cart flow is byte-for-byte unchanged elsewhere.
  const sessionSnapshot: SaleSessionSnapshot = useMemo(
    () => ({
      cart,
      manualDiscount,
      discountReason,
      discountPromotionId,
      orderTax,
      charges,
      loyaltyState,
      orderSubtype,
      deliveryInfo,
      pricingProfile,
      // Ref-held, so not read during render: augmentSnapshot fills in the real value on save.
      ageVerified: false,
      openOrder: openOrder ?? undefined,
      saleDate: saleDate || undefined,
    }),
    [cart, manualDiscount, discountReason, discountPromotionId, orderTax, charges, loyaltyState, orderSubtype, deliveryInfo, pricingProfile, openOrder, saleDate],
  );
  // The ref-held parts of a tab (age check, sale attempt key), read when the tab is saved.
  const augmentSnapshot = useCallback(
    (s: SaleSessionSnapshot): SaleSessionSnapshot => ({
      ...s,
      ageVerified: ageVerifiedRef.current,
      attemptKey: saleAttemptKeyRef.current || undefined,
    }),
    [],
  );
  // Write a tab's snapshot back into this provider's state (used on hydrate/switch/new/close).
  const applySnapshot = useCallback((s: SaleSessionSnapshot) => {
    setCart(s.cart ?? []);
    setManualDiscountState(s.manualDiscount ?? 0);
    setDiscountReason(s.discountReason ?? '');
    setDiscountPromotionId(s.discountPromotionId ?? undefined);
    setOrderTax(s.orderTax ?? 0);
    setCharges(s.charges ?? {});
    setLoyaltyState(s.loyaltyState ?? null);
    setOrderSubtype(s.orderSubtype ?? null);
    setDeliveryInfo(s.deliveryInfo ?? emptyDeliveryInfo());
    if (s.pricingProfile) setPricingProfile(s.pricingProfile);
    ageVerifiedRef.current = s.ageVerified ?? false;
    saleAttemptKeyRef.current = s.attemptKey ?? '';
    rememberOpenOrder(s.openOrder ?? null);
    setSaleDate(s.saleDate ?? '');
    // Remount the customer/loyalty panel so its chip reflects THIS tab's attached customer, and the
    // payment bar so a tender started on another tab is not carried over.
    setCustomerResetSeq((n) => n + 1);
  }, [rememberOpenOrder]);
  // Scope tabs to tenant+outlet+cashier so a shared terminal never mixes carts across users/tenants.
  const saleSessionScope =
    cfg.multiCart && orgSlug && orderOutletID && user?.id ? `${orgSlug}:${orderOutletID}:${user.id}` : '';
  const saleSessions = useSaleSessions({
    enabled: cfg.multiCart,
    scopeKey: saleSessionScope,
    snapshot: sessionSnapshot,
    apply: applySnapshot,
    augment: augmentSnapshot,
  });
  // The LoyaltyPanel remounts (customerResetSeq) on every switch; seed it with the active tab's customer.
  const initialSelectedCustomer = useMemo(() => selectedFromLoyalty(loyaltyState), [loyaltyState]);
  // Called after a completed sale (from handlePaymentConfirmed) — ref-held to avoid re-binding that
  // callback every render on the always-fresh saleSessions object.
  const finalizeSessionRef = useRef<() => void>(() => {});
  useEffect(() => {
    finalizeSessionRef.current = () => {
      if (cfg.multiCart) saleSessions.finalizeActiveSession();
    };
  });

  const menuItems: MenuItem[] = useMemo(() => {
    const seen = new Set<string>();
    const items = [...(catalogItems ?? []), ...remoteSearchItems].filter((item) => {
      if (seen.has(item.id)) return false;
      seen.add(item.id);
      return true;
    });
    return items.map((item: any) => {
      const tierPrices: Record<string, number> | undefined =
        item.prices && typeof item.prices === 'object' ? item.prices : undefined;
      // Display/charge price = the selected profile's tier price when available, else the
      // override-merged default price. New taps after a profile switch get the right price because
      // this memo recomputes when pricingProfile changes.
      const hasProfilePrice =
        !!tierPrices && !!pricingProfile && (tierPrices[pricingProfile] ?? 0) > 0;
      const profilePrice = hasProfilePrice ? tierPrices![pricingProfile] : (item.price ?? 0);
      // Fallback = a non-default profile is selected but this item has no price for it, so we
      // show the default-tier price. Surfaced as a badge so "nothing changed on switch" is explainable.
      const priceIsFallback = !!pricingProfile && !hasProfilePrice;
      // Non-billable / complimentary items are always FREE — no tier price may re-introduce
      // a charge (the server zeroes the line as a belt anyway).
      const nonBillable = item.non_billable === true || item.is_complimentary === true;
      return {
      id: item.id,
      name: item.name,
      sku: item.sku,
      description: item.description,
      price: nonBillable ? 0 : profilePrice,
      nonBillable,
      prices: tierPrices,
      priceIsFallback,
      isAvailable: item.is_available !== false,
      minSellingPrice: typeof item.min_selling_price === 'number' ? item.min_selling_price : undefined,
      maxSellingPrice: typeof item.max_selling_price === 'number' ? item.max_selling_price : undefined,
      // Only present when pos-api served cost to a manager (pos.catalog.view_cost / pos.orders.manage).
      costPrice: typeof item.cost_price === 'number' ? item.cost_price : undefined,
      category: item.category || 'Uncategorized',
      brandName: item.brand_name ?? item.brand ?? undefined,
      brandCode: item.brand_code ?? undefined,
      manufacturer: item.manufacturer ?? undefined,
      model: item.model ?? undefined,
      hasVariants: item.has_variants ?? undefined,
      variants: catalogVariants(item.variants),
      image: item.image_url,
      item_type: item.item_type,
      duration_minutes: item.duration_minutes,
      requiresAgeVerification: item.requires_age_verification,
      trackSerialNumber: item.track_serial_numbers,
      modifierGroups: item.modifier_groups,
      // stock_quantity is only populated if the backend projects it on the catalog list (see note).
      // A loose item sold from a pack counts its sealed packs too: a sale opens them by itself.
      stockQuantity: sellableStock(item),
      looseQuantity: looseStock(item),
      unit: item.unit,
      kdsStationId: item.kds_station_id || undefined,
      // Per-item tax from treasury (via inventory-api enrichment → pos-api catalog passthrough).
      taxCodeId: item.tax_code_id ?? undefined,
      taxInclusive: item.tax_inclusive ?? undefined,
      taxRate: typeof item.tax_rate === 'number' ? item.tax_rate : undefined,
      netPrice: typeof item.net_price === 'number' ? item.net_price : undefined,
      taxAmount: typeof item.tax_amount === 'number' ? item.tax_amount : undefined,
      };
    });
  }, [catalogItems, pricingProfile, remoteSearchItems]);

  // Catalog indexed by lowercase SKU — used to build the auto-added free "get" line for a
  // corresponding-pair BOGO deal (the matching item's real price/recipe/tax).
  const menuBySku = useMemo(() => {
    const m = new Map<string, MenuItem>();
    for (const it of menuItems) if (it.sku) m.set(it.sku.toLowerCase(), it);
    return m;
  }, [menuItems]);

  // Self-heal cart lines added from a STALE cached catalog row. The terminal paints
  // cache-first, so an item tapped before the background revalidation lands snapshots
  // whatever the old IndexedDB slice had — historically missing cost_price / per-item tax
  // (pre-2026-07-14 offline rows never carried them → permanent "—" cost/margin on the
  // line). Once fresh catalog data arrives, backfill ONLY the missing insight fields;
  // price, overrides and discounts are never touched.
  // Runs while rendering when the catalog changes (adjust-state-during-render), not in an effect.
  const [backfilledFrom, setBackfilledFrom] = useState<MenuItem[] | null>(null);
  if (menuItems !== backfilledFrom) {
    setBackfilledFrom(menuItems);
    if (menuItems.length > 0) {
      setCart((prev) => {
        let changed = false;
        const next = prev.map((line) => {
          const fresh = menuItems.find((m) => m.id === line.id);
          if (!fresh) return line;
          const patch: Partial<CartItem> = {};
          if (line.costPrice == null && typeof fresh.costPrice === 'number') patch.costPrice = fresh.costPrice;
          if (line.taxRate == null && typeof fresh.taxRate === 'number') {
            patch.taxRate = fresh.taxRate;
            patch.taxInclusive = fresh.taxInclusive;
            patch.taxCodeId = fresh.taxCodeId;
          }
          if (line.stockQuantity == null && typeof fresh.stockQuantity === 'number') patch.stockQuantity = fresh.stockQuantity;
          if (Object.keys(patch).length === 0) return line;
          changed = true;
          return { ...line, ...patch };
        });
        return changed ? next : prev;
      });
    }
  }

  // Corresponding-pair BOGO auto-add + sync: when a "buy" item (e.g. a Large pizza) is in the cart
  // during an active pair deal, its mapped free item (the matching Small) is auto-added as its own
  // line and its quantity kept in lockstep with the buy line — add/increase/remove the buy item and
  // the free line follows; remove it and the free line goes too. The free line is a REAL order line
  // (own SKU/recipe), so stock deducts and COGS posts normally; the happy-hour discount (mirrored in
  // `happyHour` below, recomputed authoritatively server-side) prices it to free. A manually-added
  // "get" item counts toward the earned free units so we never double it. Managed centrally here so
  // no manual step is needed and a free line can't be stranded.
  // The cart sync runs while rendering (it converges: a synced cart computes no change); the
  // "free item added" toasts are side effects, so they fire from an effect.
  const pairSync = useMemo(
    () => computePairAutoAdd(cart, activeHappyHours, (sku) => menuBySku.get(sku)),
    [cart, activeHappyHours, menuBySku],
  );
  const [pairAnnouncements, setPairAnnouncements] = useState<typeof pairSync.announcements>([]);
  if (pairSync.changed) {
    setCart(pairSync.next);
    if (pairSync.announcements.length > 0) setPairAnnouncements(pairSync.announcements);
  }
  useEffect(() => {
    for (const a of pairAnnouncements) {
      toast.success(`🎉 Free ${a.name}${a.qty > 1 ? ` ×${a.qty}` : ''} added`, { id: `hh-free-${a.sku}` });
    }
  }, [pairAnnouncements]);

  // Pricing tiers (Retail/Wholesale/custom) from inventory via pos-api — drives the price selector.
  const { data: tiersResp } = usePricingTiers();
  const pricingTiers = useMemo(() => tiersResp?.data ?? [], [tiersResp]);
  // Default the profile once tiers load (adjusted while rendering, not in an effect).
  if (!pricingProfile && pricingTiers.length > 0) {
    setPricingProfile((pricingTiers.find((t) => t.is_default) ?? pricingTiers[0]).code);
  }

  const { data: serverCategories } = useCategories();
  // Typed category list (with icons) consumed by CategoryNav. CategoryNav owns
  // the "All" tab, so it is not included here. Falls back to deriving categories
  // from item names (no icons) when the server returns none.
  const categories = useMemo(() => {
    const byName = new Map<string, { name: string; icon?: string; image_url?: string }>();
    for (const category of serverCategories ?? []) byName.set(category.name.toLowerCase(), category);
    for (const name of Array.from(new Set(menuItems.map((i) => i.category))).sort()) {
      const key = name.toLowerCase();
      if (!byName.has(key)) byName.set(key, { name });
    }
    return Array.from(byName.values());
  }, [serverCategories, menuItems]);

  // Brand list (retail) derived from the items actually present, so only brands with
  // sellable items show. The "All" tab is owned by the nav, like categories.
  const brands = useMemo(() => {
    const names = Array.from(new Set(menuItems.map((i) => i.brandName).filter(Boolean) as string[])).sort();
    return names.map((name) => ({ name }));
  }, [menuItems]);

  // All filtering is CLIENT-SIDE over the complete catalog (cache-first source):
  // category (category mode) or brand (brand mode), then free-text search by
  // name / sku / barcode. Switching Category↔Brand resets the other axis to 'All'.
  const matchedItems = useMemo(() => {
    let items = menuItems;
    if (pickerMode === 'category' && activeCategory !== 'All') {
      items = items.filter((i) => i.category === activeCategory);
    }
    if (pickerMode === 'brand' && activeBrand !== 'All') {
      items = items.filter((i) => i.brandName === activeBrand);
    }
    const q = searchQuery.trim().toLowerCase();
    if (q) {
      items = items.filter((i) =>
        (i.name ?? '').toLowerCase().includes(q) ||
        (i.sku ?? '').toLowerCase().includes(q) ||
        (i.barcode?.toLowerCase().includes(q) ?? false),
      );
    }
    return items;
  }, [menuItems, pickerMode, activeCategory, activeBrand, searchQuery]);

  const totalItems = matchedItems.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / PAGE_SIZE));

  // The grid renders one page at a time, sliced from the fully-filtered set.
  const filteredItems = useMemo(
    () => matchedItems.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE),
    [matchedItems, page, PAGE_SIZE],
  );

  // Keep the current page in range if the filtered set shrinks (search/category change,
  // or the catalog updates after a background revalidation).
  if (page > totalPages) setPage(totalPages);

  // Nothing to show because nothing could be loaded, which the grid must not call "No items found".
  // An offline till with an empty list never had this outlet's products saved.
  const isOnline = useEffectiveOnline();
  const menuUnavailable: 'failed' | 'offline' | null =
    totalItems > 0 ? null
    : !isOnline && menuItems.length === 0 ? 'offline'
    : menuFailed || remoteSearchFailed ? 'failed'
    : null;
  const retryMenu = useCallback(() => {
    if (menuFailed) void reloadMenu();
    if (remoteSearchFailed) runRemoteSearch(searchQuery.trim());
  }, [menuFailed, reloadMenu, remoteSearchFailed, runRemoteSearch, searchQuery]);

  // ─── Item Add Flow ──────────────────────────────────────────────────────

  const addItemToCart = useCallback(
    (item: MenuItem, mods?: Record<string, string[]>, qty = 1, serialNumber?: string) => {
      const modifierDetails = selectedModifierDetails(item.modifierGroups, mods);
      const modTotal = modifiersTotal(modifierDetails);

      let totalQtyForSku = 0;
      let updatedCart: CartItem[] = [];
      setCart((prev) => {
        const next = (() => {
          if (mods || serialNumber) {
            return [...prev, { ...item, quantity: qty, selectedModifiers: mods, selectedModifierDetails: modifierDetails, modifierTotal: modTotal, serialNumber }];
          }
          const existing = prev.find((c) => c.id === item.id && !c.selectedModifiers && !c.promoFree);
          if (existing) {
            return prev.map((c) =>
              c.id === item.id && !c.selectedModifiers && !c.promoFree ? { ...c, quantity: c.quantity + qty } : c
            );
          }
          return [...prev, { ...item, quantity: qty }];
        })();
        totalQtyForSku = next.filter((c) => c.sku === item.sku).reduce((s, c) => s + c.quantity, 0);
        updatedCart = next;
        return next;
      });

      // Waiter/cashier alert: this item is covered by a live happy-hour/BOGO deal. For BOGO,
      // give a concrete "add N more" nudge (or celebrate a completed cycle) instead of just
      // naming the deal — e.g. "Add 1 more Burger to unlock Buy 1 Get 1 Free" then, once they
      // do, "Buy 1 Get 1 Free applied on Burger!". Keyed by sku so re-adding the same item
      // replaces the toast instead of stacking duplicates. Shared with Add Sale via
      // lib/pos/auto-apply-discounts (a corresponding-pair BOGO returns null here — the reconcile
      // effect above announces its own auto-added free line instead).
      const announcement = describeAutoApplyAnnouncement(
        item, updatedCart, totalQtyForSku, activeHappyHours, (posSettings as any)?.currency ?? 'KES',
      );
      if (announcement) {
        const toastFn = announcement.type === 'success' ? toast.success : toast.info;
        toastFn(announcement.message, { id: announcement.toastId });
      }

      // Interchangeable items (C37): the cart now asks for more than this outlet holds, so offer
      // an alternative that is in stock. inventory-api returns none while the tenant has it off.
      if (!mods && !serialNumber && pageTenantId && isEffectivelyOnline() &&
          shouldOfferAlternatives(item.stockQuantity, totalQtyForSku)) {
        apiClient
          .get<{ enabled?: boolean; items?: AlternativeItem[] }>(
            `/api/v1/${pageTenantId}/pos/catalog/items/${encodeURIComponent(item.id)}/alternatives`,
          )
          .then((res) => {
            if (!res?.enabled) return;
            const alt = pickAlternative(res.items ?? [], (id) => menuItems.some((m) => m.id === id));
            const altItem = alt && menuItems.find((m) => m.id === alt.item_id);
            if (!alt || !altItem) return;
            toast.info(`${item.name} is short here. ${alt.name} has ${alt.available} in stock.`, {
              id: `alt-${item.id}`,
              action: {
                label: `Sell ${alt.name}`,
                onClick: () => setCart((prev) => swapLine(prev, item.id, altItem, qty)),
              },
            });
          })
          .catch(() => { /* no alternatives shown; the sale goes on as rung up */ });
      }

      // The grid price already reflects the selected profile (menuItems carries every tier's price).
      // Only when the profile price isn't in the local map do we resolve it from inventory-api —
      // e.g. a tier with quantity-break pricing not included in the bulk payload.
      const defaultCode = (pricingTiers.find((tt) => tt.is_default) ?? pricingTiers[0])?.code;
      const tenantId = pageTenantId;
      const hasLocalProfilePrice =
        !!item.prices && typeof item.prices[pricingProfile] === 'number' && item.prices[pricingProfile] > 0;
      if (!mods && !serialNumber && tenantId && pricingProfile && pricingProfile !== defaultCode && !hasLocalProfilePrice) {
        apiClient
          .get<{ unit_price?: number }>(
            `/api/v1/${tenantId}/pos/catalog/pricing/resolve?item_id=${encodeURIComponent(item.id)}&quantity=${qty}&profile=${pricingProfile}`,
          )
          .then((res) => {
            if (res && typeof res.unit_price === 'number' && res.unit_price > 0) {
              setCart((prev) =>
                prev.map((c) => (c.id === item.id && !c.selectedModifiers ? { ...c, price: res.unit_price as number } : c)),
              );
            }
          })
          .catch(() => {
            /* keep the default-tier price on failure */
          });
      }
    },
    [pricingProfile, pricingTiers, user, activeHappyHours, posSettings, menuItems, pageTenantId],
  );

  const proceedWithItem = useCallback(
    (item: MenuItem) => {
      // Variants take precedence: pick the variant first, then fall through to modifiers/add
      // (handled by the variant picker modal which re-enters this flow with the chosen variant).
      if (item.hasVariants || item.variants?.length) {
        setVariantItem(item);
        return;
      }
      if (item.trackSerialNumber) {
        setSerialPrompt({
          item,
          callback: (sn: string) => {
            setSerialPrompt(null);
            if (item.modifierGroups?.length) {
              setModifierItem(item);
            } else {
              addItemToCart(item, undefined, 1, sn);
            }
          },
        });
        return;
      }
      if (item.modifierGroups?.length) {
        setModifierItem(item);
        return;
      }
      addItemToCart(item);
    },
    [addItemToCart]
  );

  // Variant chosen from the picker or scanned: the line is the variant's own child item
  // (lib/pos/variants.ts variantLineItem), then modifiers open for it or it goes to the cart.
  const handleVariantChosen = useCallback(
    (item: MenuItem, variant: ItemVariant, qty = 1) => {
      const variantItem = variantLineItem(item, variant);
      setVariantItem(null);
      if (variantItem.modifierGroups?.length) {
        setModifierItem(variantItem);
        return;
      }
      addItemToCart(variantItem, undefined, qty);
    },
    [addItemToCart]
  );

  const handleItemTap = useCallback((item: MenuItem) => {
    // Clicking any search result — a grid tile, a scanned/typed exact match — clears the search
    // box immediately, ready for the next lookup, instead of leaving the stale query sitting there
    // (same "search → pick → clears" contract as the shared SearchAddTable component/Add Sale page).
    handleSearchChange('');
    // Oversell guard (ALL use-cases/roles now): if the item is stock-tracked and adding this unit
    // would push the balance below zero, intercept for the manager out-of-stock override. Uses the
    // TOTAL in-cart qty for the item so topping up a partly-allocated line also trips it.
    if (isStockTracked(item.item_type) && item.stockQuantity !== undefined) {
      const inCartQty = cart
        .filter((c) => c.id === item.id && !c.selectedModifiers && !c.promoFree)
        .reduce((s, c) => s + c.quantity, 0);
      // Already approved for oversell earlier in this order AND still on the cart (inCartQty > 0)
      // — don't re-prompt. If it was fully removed since, inCartQty is back to 0 and this is
      // treated as a fresh add, correctly re-prompting.
      const alreadyApproved = oversoldApprovedIds.has(item.id) && inCartQty > 0;
      if (!alreadyApproved && inCartQty + 1 > item.stockQuantity) {
        setPendingOverride(item);
        return;
      }
    }
    if (item.requiresAgeVerification) {
      setAgePrompt({
        item,
        callback: () => {
          setAgePrompt(null);
          // Record that the cashier confirmed the customer's age for this sale —
          // sent as age_verified so the backend age gate passes (defence in depth).
          ageVerifiedRef.current = true;
          proceedWithItem(item);
        },
      });
      return;
    }
    proceedWithItem(item);
  }, [cart, proceedWithItem, handleSearchChange, oversoldApprovedIds]);

  // Weighed-goods add: the scale returns grams; we add a generic line priced by weight (kg as qty),
  // mirroring the legacy /retail scale flow. Operators set the unit price from the cart afterwards.
  const handleScaleAddToCart = useCallback((weightGrams: number) => {
    const weightKg = weightGrams / 1000;
    const weighedItem: MenuItem = {
      id: `scale-${Date.now()}`,
      name: 'Weighed Item',
      sku: 'SCALE',
      price: 0,
      category: 'Weighed',
      item_type: 'GOODS',
    };
    addItemToCart(weighedItem, undefined, weightKg);
  }, [addItemToCart]);

  // ─── Barcode Scanner (global — only fires when no input is focused) ────────

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const handleKeyDown = (e: KeyboardEvent) => {
      // Only active when focus is NOT on any input
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      if (e.key === 'Enter' && barcodeBuffer.length >= 4) {
        const match = findByScanCode(menuItems, barcodeBuffer);
        const variantMatch = match ? undefined : findVariantByScanCode(menuItems, barcodeBuffer);
        if (match) {
          handleItemTap(match);
          toast.success(`Scanned: ${match.name}`);
        } else if (variantMatch) {
          handleVariantChosen(variantMatch.item, variantMatch.variant);
          toast.success(`Scanned: ${variantLineName(variantMatch.item, variantMatch.variant)}`);
        } else {
          toast.error(`No item found for barcode: ${barcodeBuffer}`);
        }
        setBarcodeBuffer('');
        return;
      }
      // Retail keyboard-first checkout: Enter (no pending scan) finalizes → payment.
      if (e.key === 'Enter' && cfg.keyboardCheckout) {
        e.preventDefault();
        placeOrderRef.current();
        return;
      }
      if (/^[a-zA-Z0-9]$/.test(e.key)) {
        setBarcodeBuffer((prev) => prev + e.key);
        clearTimeout(timer);
        timer = setTimeout(() => setBarcodeBuffer(''), 300);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      clearTimeout(timer);
    };
  }, [barcodeBuffer, menuItems, handleItemTap, handleVariantChosen, cfg.keyboardCheckout]);

  // Handle Enter in the search box to attempt barcode lookup
  const handleSearchKeyDown = useCallback((e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' && searchQuery.trim().length >= 3) {
      // Scan/type-to-cart: exact SKU or barcode match adds the item straight to the cart.
      const match = findByScanCode(menuItems, searchQuery);
      if (match) {
        // handleItemTap already clears the search box on any successful pick.
        handleItemTap(match);
        toast.success(`Scanned: ${match.name}`);
        e.preventDefault();
        return;
      }
      // A variant's own barcode or SKU adds that exact size/colour.
      const variantMatch = findVariantByScanCode(menuItems, searchQuery);
      if (variantMatch) {
        handleSearchChange('');
        handleVariantChosen(variantMatch.item, variantMatch.variant);
        toast.success(`Scanned: ${variantLineName(variantMatch.item, variantMatch.variant)}`);
        e.preventDefault();
      }
    }
  }, [searchQuery, menuItems, handleItemTap, handleVariantChosen, handleSearchChange]);

  // ─── Cart Operations ────────────────────────────────────────────────────

  const updateQuantity = (index: number, delta: number) => {
    setCart((prev) =>
      prev.map((c, i) => (i === index ? { ...c, quantity: c.quantity + delta } : c)).filter((c) => c.quantity > 0)
    );
  };

  // Absolute quantity set — lets the cashier TYPE a quantity (e.g. 120) instead of
  // tapping "+" 120 times. Oversell-aware: setting a stock-tracked, mergeable line
  // above available stock routes through the same out-of-stock manager override the
  // "+" stepper uses; qty ≤ 0 removes the line.
  const setLineQuantity = (index: number, qty: number) => {
    const item = cart[index];
    if (!item) return;
    const next = normalizeQuantity(qty, isFractionalUnit(item.unit));
    if (!Number.isFinite(next) || next <= 0) {
      setCart((prev) => prev.filter((_, i) => i !== index));
      return;
    }
    if (
      !item.selectedModifiers && !item.promoFree && isStockTracked(item.item_type) && item.stockQuantity !== undefined &&
      !oversoldApprovedIds.has(item.id)
    ) {
      const otherLinesQty = cart
        .filter((c, i) => i !== index && c.id === item.id && !c.selectedModifiers && !c.promoFree)
        .reduce((s, c) => s + c.quantity, 0);
      if (otherLinesQty + next > item.stockQuantity) {
        setPendingOverride(item);
        return;
      }
    }
    setCart((prev) => prev.map((c, i) => (i === index ? { ...c, quantity: next } : c)));
  };

  // Cart "+" stepper: like adding one more unit, but routes an oversell (past-stock) increment on a
  // mergeable line through the out-of-stock manager override (the approval re-adds one unit, which
  // merges onto the same line). Modifier/promo lines and untracked items just bump directly.
  // Declared AFTER updateQuantity (a plain function) so it never references it before initialization.
  const incrementCartLine = (index: number) => {
    const item = cart[index];
    if (!item) return;
    if (
      !item.selectedModifiers && !item.promoFree && isStockTracked(item.item_type) && item.stockQuantity !== undefined &&
      !oversoldApprovedIds.has(item.id)
    ) {
      const inCartQty = cart
        .filter((c) => c.id === item.id && !c.selectedModifiers && !c.promoFree)
        .reduce((s, c) => s + c.quantity, 0);
      if (inCartQty + 1 > item.stockQuantity) {
        setPendingOverride(item);
        return;
      }
    }
    updateQuantity(index, 1);
  };

  const removeFromCart = (index: number) => {
    setCart((prev) => prev.filter((_, i) => i !== index));
  };

  const clearCart = () => {
    // A cleared cart is a new sale: the next send mints a fresh attempt key and makes its own order.
    saleAttemptKeyRef.current = '';
    rememberOpenOrder(null);
    // Kept until here, not reset when the order is created: a retry must bill the same date.
    setSaleDate('');
    setCart([]);
    ageVerifiedRef.current = false;
    setManualDiscountState(0);
    setDiscountReason('');
    setDiscountPromotionId(undefined);
    setOrderTax(0);
    setCharges({});
    // Every cart reset (sale placed, parked, voided, or Clear all) detaches the customer and
    // falls back to the Walk-in default — the last customer served must never silently stick
    // to the NEXT sale. customerResetSeq remounts the LoyaltyPanel (its picker state is local).
    setLoyaltyState(null);
    setCustomerResetSeq((s) => s + 1);
    // A job sheet belongs to the job it was written for.
    setJobDraft(emptyJobDraft());
  };

  // Services job: set one cart line's spec sheet (size, material, vehicle reg...).
  const setLineJobSpecs = (index: number, specs: Record<string, string>) => {
    setCart((prev) => prev.map((it, i) => (i === index ? { ...it, jobSpecs: specs } : it)));
  };

  // Apply or clear a manual order-level discount (KES amount). promotionId is set only when the
  // discount came from a real applied deal/promo code (not a manager's free-form discount) —
  // threaded through to order creation so the server can enforce that promotion's redemption cap.
  const applyDiscount = (amount: number, reason: string, promotionId?: string) => {
    setManualDiscountState(Math.max(0, amount));
    setDiscountReason(reason);
    setDiscountPromotionId(promotionId);
    setDiscountOpen(false);
  };

  // Manager quick-edit: order-level tax added on top of per-line tax (0 clears it).
  const applyOrderTax = (amount: number) => {
    setOrderTax(Math.max(0, amount));
    setOrderTaxOpen(false);
  };

  // Manager quick-edit: additional costs (packaging/service/shipping); zero entries drop out.
  const applyCharges = (next: Record<string, number>) => {
    const cleaned: Record<string, number> = {};
    for (const [k, v] of Object.entries(next)) {
      if (v > 0) cleaned[k] = v;
    }
    setCharges(cleaned);
    setChargesOpen(false);
  };

  // repriceCart switches the pricing profile and re-resolves each cart line's base price against the
  // matching inventory pricing tier (RETAIL/WHOLESALE). On any failure a line keeps its current price.
  const repriceCart = useCallback(
    async (profile: string) => {
      setPricingProfile(profile);
      const tenantId = pageTenantId;
      if (cart.length === 0 || !tenantId) return;
      setRepricing(true);
      try {
        const updated = await Promise.all(
          cart.map(async (c) => {
            // Non-billable lines stay FREE — no pricing tier may re-introduce a charge.
            if (c.nonBillable) return c;
            // Fast path: the line already carries every tier's price from the catalog payload.
            const local = c.prices?.[profile];
            if (typeof local === 'number' && local > 0) {
              return { ...c, price: local };
            }
            // Fallback: quantity-aware resolve against inventory (handles tiers not in the map).
            try {
              const res = await apiClient.get<{ unit_price?: number }>(
                `/api/v1/${tenantId}/pos/catalog/pricing/resolve?item_id=${encodeURIComponent(c.id)}&quantity=${c.quantity}&profile=${profile}`
              );
              if (res && typeof res.unit_price === 'number' && res.unit_price > 0) {
                return { ...c, price: res.unit_price };
              }
            } catch {
              /* keep current price on failure */
            }
            return c;
          })
        );
        setCart(updated);
      } finally {
        setRepricing(false);
      }
    },
    [cart, user]
  );

  const updateCourse = (index: number, course: CourseValue) => {
    setCart((prev) => prev.map((c, i) => i === index ? { ...c, courseNumber: course } : c));
  };

  // Assign a cart line to a seat/guest (1-based; 0 = shared). Drives split-by-item pre-population.
  const setItemSeat = (index: number, seat: number) => {
    setCart((prev) => prev.map((c, i) => i === index ? { ...c, seat: seat || undefined } : c));
  };

  // Per-item tax: each line carries its own treasury-sourced rate/inclusive flag (enriched by
  // inventory-api, passed through pos-api). We aggregate per line instead of applying one flat
  // outlet rate over the whole cart — this eliminates the double-tax on tax-inclusive items and
  // honours each item's real rate. `taxRate` (posSettings.vat_rate) is now only the LEGACY fallback
  // for items with no treasury tax info. See src/lib/pos/cart-tax.ts.
  // BOGO auto-add: `item.quantity` stays the PAID quantity (so +/- controls are unchanged); the
  // free "get" units are DERIVED and folded into the EFFECTIVE quantity used for totals, stock,
  // and the persisted order line. A 100%-off deal makes them free; a <100% deal charges the
  // reduced rate — both via the standard BOGO discount, which keys off the effective quantity.
  const bogoFreeFor = useCallback(
    (item: CartItem) => bogoFreeUnitsForSku(item.sku, item.quantity, activeHappyHours),
    [activeHappyHours],
  );
  const effectiveQtyFor = useCallback(
    (item: CartItem) => item.quantity + bogoFreeFor(item),
    [bogoFreeFor],
  );

  const { subtotal, tax, inclusiveTax } = useMemo(() => {
    const lines = cart.map((item) => ({
      // Gross over the effective quantity (paid + BOGO free units); the free units' value is
      // then removed by the happy-hour discount below, mirroring pos-api's line/total math.
      gross: (item.price + (item.modifierTotal ?? 0)) * effectiveQtyFor(item),
      taxRate: item.taxRate,
      taxInclusive: item.taxInclusive,
    }));
    const r = computeCartTax(lines, taxRate * 100);
    return { subtotal: r.subtotal, tax: r.tax, inclusiveTax: r.inclusiveTax };
  }, [cart, taxRate, effectiveQtyFor]);
  const loyaltyDiscount = loyaltyState?.redeemDiscount ?? 0;
  const chargesTotal = Object.values(charges).reduce((s, v) => s + (v > 0 ? v : 0), 0);
  // Live happy-hour auto-discount — mirrors pos-api's checkout evaluator so the cashier sees the
  // deal (discount line + per-item badge) BEFORE placing. The server recomputes authoritatively.
  const happyHour = useMemo(() => {
    const lines: HHLine[] = cart.map((item) => {
      const unit = item.price + (item.modifierTotal ?? 0);
      const qty = item.quantity + bogoFreeUnitsForSku(item.sku, item.quantity, activeHappyHours);
      return { sku: item.sku, category: item.category, unitPrice: unit, quantity: qty, total: unit * qty };
    });
    return computeHappyHour(lines, activeHappyHours, (posSettings as any)?.currency ?? 'KES');
  }, [cart, activeHappyHours, posSettings]);
  const happyHourDiscount = happyHour.total;
  // Alert the cashier when a happy-hour/auto discount opens or closes WHILE items already sit in
  // the cart (e.g. the clock crosses into/out of a window on an open tab) — addItemToCart's toast
  // only fires at the moment of adding, so a standing cart would otherwise change its total
  // silently on the next activeHappyHours poll with no visible cue.
  const prevHappyHourDiscountRef = useRef(0);
  useEffect(() => {
    const prev = prevHappyHourDiscountRef.current;
    if (cart.length > 0) {
      if (prev <= 0 && happyHourDiscount > 0) {
        toast.success(`🎉 ${happyHour.promoName || 'A discount'} is now active on this order!`, { id: 'happy-hour-window' });
      } else if (prev > 0 && happyHourDiscount <= 0) {
        toast.info('The active discount window has ended for this order.', { id: 'happy-hour-window' });
      }
    }
    prevHappyHourDiscountRef.current = happyHourDiscount;
  }, [cart.length, happyHourDiscount, happyHour.promoName]);
  // Round-off applied ONCE at the order level per the tenant's central tax setting (default: up to
  // a whole shilling, QA req 5), the same math pos-api's finalizeTotals runs, so till total ==
  // stored total.
  const { roundOff, total } = applyRoundOff(
    subtotal + tax + orderTax + chargesTotal - loyaltyDiscount - manualDiscount - happyHourDiscount,
    { mode: posSettings?.round_off, step: posSettings?.round_off_step },
  );
  const cartItemCount = cart.reduce((s, c) => s + c.quantity, 0);

  // ─── Place Order ────────────────────────────────────────────────────────

  const handleFireCourse = async (course: number) => {
    if (!currentOrderId || firingCourse !== null) return;
    setFiringCourse(course);
    const tenantId = pageTenantId;
    try {
      await apiClient.post(`/api/v1/${tenantId}/pos/orders/${currentOrderId}/fire-course`, { course });
      setFiredCourses(course);
      const courseName = COURSES.find((c) => c.value === course)?.label ?? `Course ${course}`;
      toast.success(`${courseName} fired to kitchen`);
    } catch (e) {
      toast.error(await apiErrorMessage(e, 'Failed to fire course'));
    } finally {
      setFiringCourse(null);
    }
  };

  const orderLines = cart.map((item) => {
    const freeQty = bogoFreeUnitsForSku(item.sku, item.quantity, activeHappyHours);
    const effQty = item.quantity + freeQty;
    return ({
    catalog_item_id: item.id,
    sku: item.sku || '',
    name: item.name,
    // Drives server-side KDS station routing (kitchen vs bar) via category_filter — without
    // it the server falls back to fragile name-substring matching or the first station.
    category: item.category,
    // BOGO: send the EFFECTIVE quantity (paid + free) so stock deducts every physical unit and
    // pos-api's calculateBOGODiscount prices the free/discounted "get" units. total_price is the
    // gross over the effective quantity; the server subtracts the BOGO discount at checkout.
    quantity: effQty,
    unit_price: item.price + (item.modifierTotal ?? 0),
    total_price: (item.price + (item.modifierTotal ?? 0)) * effQty,
    course_number: item.courseNumber ?? 0,
    // Per-line tax exactly as this till charged it (treasury-enriched catalog) — the server
    // uses these to make the recorded payable equal the amount rung up (no phantom flat VAT).
    ...(item.taxCodeId ? { tax_code_id: item.taxCodeId } : {}),
    ...(item.taxInclusive != null ? { price_includes_tax: item.taxInclusive } : {}),
    ...(typeof item.taxRate === 'number' ? { tax_rate: item.taxRate } : {}),
    metadata: {
      ...(item.seat ? { seat: item.seat } : {}),
      // Sent as the resolved {group,option,price} details, not the raw group→option-id map —
      // pos-api persists these straight to POSLineModifier with no second catalog lookup.
      ...(item.selectedModifierDetails?.length ? { modifiers: item.selectedModifierDetails } : {}),
      ...(item.notes ? { notes: item.notes } : {}),
      ...(cleanSpecs(item.jobSpecs) ? { job_specs: cleanSpecs(item.jobSpecs) } : {}),
      ...(item.serialNumber ? { serial_number: item.serialNumber } : {}),
      // Sold in place of another item (C37 interchangeable items): the line is what left the
      // shelf; this records what the customer asked for, for the substitutions report.
      ...(item.substitutedFor ? { substituted_for: item.substitutedFor } : {}),
      // Selling-price guardrails so the backend hard-blocks out-of-band prices (manager override).
      ...(item.minSellingPrice != null ? { min_price: item.minSellingPrice } : {}),
      ...(item.maxSellingPrice != null ? { max_price: item.maxSellingPrice } : {}),
      // The preset catalog price travels on EVERY edited line (markdown or markup) so the
      // backend audits against it — the price_override flag additionally marks markdowns
      // (the server gates those via price.override regardless of the flag).
      ...(item.originalPrice != null ? { original_price: item.originalPrice } : {}),
      ...(item.originalPrice != null && item.price < item.originalPrice
        ? { price_override: true, override_reason: item.overrideReason ?? '' }
        : {}),
      // Free-of-charge flag (ugali-type accompaniments / supplies) — the server zeroes the
      // line on this marker even if a price sneaks in.
      ...(item.nonBillable ? { non_billable: true } : {}),
      // BOGO free-unit count folded into the quantity above (for the receipt "N + M free" note).
      ...(freeQty > 0 ? { bogo_free_qty: freeQty } : {}),
    },
  }); });

  // Silent kitchen/bar STATION chit print for a set of cart lines, honoring the outlet's
  // printer setup — shared by send-to-kitchen (all lines, no banner) and add-to-bill
  // (delta lines + "ADDITIONAL ITEMS" banner). Only fires when NO Local Print Agent is
  // online (the server queue owns printing then — printing here too would double-print)
  // and the outlet enabled auto_print_kitchen. Never opens a browser dialog.
  const printStationTicketsForLines = useCallback((ticketLines: CartItem[], banner: string | undefined, orderNumber: string) => {
    if (!isHospitality || ticketLines.length === 0) return;
    if ((posSettings as any)?.print_agent_online) return;
    if (!((posSettings as any)?.auto_print_kitchen ?? false)) return;
    void printKitchenBarTickets({
      orderNumber,
      tableRef: tableName ? `Table ${tableName}` : '',
      bannerLabel: banner,
      // Same order-type line the server chit prints (TAKEAWAY, DELIVERY, DINE-IN...).
      chitLabel: chitLabelFor({ subtype: orderSubtype ?? defaultOrderSubtype, customerName: loyaltyState?.customerName }),
      lines: ticketLines.map((c) => {
        const eff = effectiveQtyFor(c);
        return {
          name: c.name,
          // Kitchen/bar must prepare the free BOGO unit too → effective quantity.
          quantity: eff,
          category: c.category,
          modifiers: c.selectedModifierDetails,
          notes: c.notes,
          unitPrice: c.price + (c.modifierTotal ?? 0),
          totalPrice: (c.price + (c.modifierTotal ?? 0)) * eff,
          kdsStationId: c.kdsStationId,
        };
      }),
      kdsStations: kdsStationsData?.data ?? [],
      stations: (posSettings as any)?.printer_profiles ?? [],
      includeCustomerBill: false,
      currency: (posSettings as any)?.currency ?? 'KES',
      autoPrintKitchen: true,
      autoPrintBill: false,
      silent: true,
    }).then((res) => {
      if (res.skipped.length > 0) {
        toast.info(`Ticket print skipped (no printer): ${[...new Set(res.skipped)].join(', ')} — check Settings → Receipt.`);
      }
    });
  }, [isHospitality, posSettings, tableName, kdsStationsData, effectiveQtyFor, orderSubtype, defaultOrderSubtype, loyaltyState?.customerName]);

  // Order-level metadata for a new order: delivery dropoff details for a delivery, the job sheet
  // for a services job order.
  const buildOrderMetadata = (): Record<string, unknown> | undefined => {
    if (orderSubtype === 'delivery') {
      // The area pin lets pos-api price the delivery from logistics and the rider navigate.
      const address = [deliveryInfo.address, deliveryInfo.areaName].filter(Boolean).join(', ');
      return {
        ...(address ? { delivery_address: address } : {}),
        ...(deliveryInfo.notes ? { delivery_notes: deliveryInfo.notes } : {}),
        ...(deliveryInfo.lat != null && deliveryInfo.lng != null
          ? { delivery_lat: deliveryInfo.lat, delivery_lng: deliveryInfo.lng }
          : {}),
        ...(deliveryInfo.areaName ? { delivery_area: deliveryInfo.areaName } : {}),
      };
    }
    if (jobProfile) return { job: jobDraftToMetadata(jobDraft) };
    return undefined;
  };

  // A job order needs a customer phone (to call or message when it is ready) and every required
  // spec on every line. Returns the problem to show, or null when the job can be created.
  const jobValidationError = (): string | null => {
    if (!jobProfile) return null;
    if (!loyaltyState?.customerPhone) return `Attach the customer (with a phone number) before creating the ${jobProfile.job_label.toLowerCase()}.`;
    const required = (jobProfile.spec_fields ?? []).filter((f) => f.required);
    for (const line of cart) {
      for (const f of required) {
        if (!line.jobSpecs?.[f.key]?.trim()) return `${line.name}: fill in ${f.label}.`;
      }
    }
    return null;
  };

  // settled (optional) carries the just-created order so the receipt fetch never races the async
  // setCurrentOrderId state update in the inline-bar flow — the terminal reliably shows the printable
  // receipt right after payment (QA: a print-receipt option on the terminal, not only under All Sales).
  const handlePaymentConfirmed = useCallback(async (settled?: CreatedOrder) => {
    const settledOrderId = settled?.orderId || currentOrderId;
    const settledOrderNumber = settled?.orderNumber || currentOrderNumber;
    toast.success(`Order ${settledOrderNumber} paid!`);
    // Loyalty feedback: when the sale carried a registered customer, tell the cashier the points the
    // customer earned (credited server-side on pos.sale.finalized). Anonymous walk-ins earn nothing,
    // so this only shows when a loyalty phone was attached.
    const earnRate = loyaltyPrograms?.[0]?.earn_rate ?? 0;
    if (loyaltyState?.customerPhone && earnRate > 0) {
      const pts = Math.floor(total * earnRate);
      if (pts > 0) {
        toast.success(`+${pts} loyalty pt${pts === 1 ? '' : 's'} for ${loyaltyState.customerName || loyaltyState.customerPhone}`);
      }
    }
    clearCart();
    // Multi-cart: this tab's sale is done — close it and move to a neighbour (JamPos "close the tab
    // once the sale is complete"). Keeps the lone tab when it's the only one open. No-op off retail.
    finalizeSessionRef.current();
    setPaymentOpen(false);
    setCurrentOrderId('');
    setCurrentOrderCourses([]);
    setFiredCourses(0);

    // Release the table back to available after payment
    if (tableId) {
      releaseTable.mutate(tableId);
    }

    // Fetch receipt data and show the receipt preview (the terminal's after-payment print surface).
    // Fetch + open + the async eTIMS merge all live in useReceiptAfterSale now — shared verbatim
    // with every other settle surface (Add Sale, Tables, Layaway completion, Returns).
    await showReceiptForOrder(settledOrderId);
  }, [currentOrderNumber, currentOrderId, tableId, releaseTable, total, loyaltyState, loyaltyPrograms, showReceiptForOrder]);

  // What is being sold, as every path that creates an order sends it (tender bar, Place Order and
  // Save to Drafts). One builder on purpose: the tender bar once left out the manual discount, so
  // the discounted payment fell short of the order and the paid sale stayed a draft.
  const salePayload = () => ({
    outletId: orderOutletID,
    orderSubtype: orderSubtype ?? defaultOrderSubtype,
    tableId: tableId || undefined,
    coversCount: coversParam > 1 ? coversParam : undefined,
    discountAmount: (loyaltyDiscount + manualDiscount) || undefined,
    discountReason: discountReason || undefined,
    promotionId: discountPromotionId,
    orderTaxAmount: orderTax || undefined,
    charges: chargesTotal > 0 ? charges : undefined,
    customerPhone: loyaltyState?.customerPhone || undefined,
    customerName: loyaltyState?.customerName || undefined,
    ageVerified: ageVerifiedRef.current || undefined,
    businessDate: saleDate || undefined,
    // Delivery orders carry the dropoff details so pos-api can build a logistics delivery task
    // when a rider is dispatched. Address/notes come from the customer capture step.
    metadata: buildOrderMetadata(),
    lines: orderLines,
  });

  // Point the payment and split modals at an order. `serverOrder` is the create or read response:
  // its line ids are the real ones (needed by per-line set-aside/replace) and its balance is what
  // must be collected. The cart stands in for an order queued on this device.
  const showCurrentOrder = (ord: CreatedOrder, serverOrder?: any) => {
    setCurrentOrderId(ord.orderId);
    setCurrentOrderNumber(ord.orderNumber);
    const serverLines: any[] = serverOrder?.edges?.lines ?? serverOrder?.lines ?? [];
    setCurrentOrderLines(serverLines.length ? mapServerLines(serverLines) : cart.map((item) => {
      const eff = effectiveQtyFor(item);
      return {
        id: item.id,
        name: item.name,
        quantity: eff,
        unitPrice: item.price + (item.modifierTotal ?? 0),
        totalPrice: (item.price + (item.modifierTotal ?? 0)) * eff,
        seat: item.seat,
      };
    }));
    setResumeTotal(ord.due ?? null);
  };

  // An order was created (or queued) for this cart: remember it for a retry and make it current.
  // `tabId` is the Sale tab that asked for it. If the cashier has moved to another tab since, the
  // order is filed with its own tab and this one is left alone.
  const adoptCreatedOrder = (data: any, sale: { clientReference: string; signature: string; tabId: string }): CreatedOrder => {
    const ord: CreatedOrder = {
      orderId: data.id || data.order_id || '',
      orderNumber: data.order_number || '',
      offline: !!data.offline,
      due: typeof data.total_amount === 'number' ? balanceDue(data) : undefined,
    };
    const open: OpenOrder | null = ord.orderId
      ? {
          orderId: ord.orderId, orderNumber: ord.orderNumber, offline: ord.offline,
          clientReference: sale.clientReference, signature: sale.signature,
        }
      : null;
    // pos-api seats the order at its table on create (also for a synced offline order), so only
    // older servers need this call; it is idempotent there. Never for an offline order: its local
    // id is not a server order and would leave the table showing no bill.
    if (tableId && ord.orderId && !ord.offline) assignTable.mutate({ tableId, orderId: ord.orderId });

    const tabs = useSaleSessionsStore.getState();
    if (saleSessions.enabled && tabs.activeId !== sale.tabId) {
      const left = tabs.sessions.find((s) => s.id === sale.tabId);
      if (left) tabs.updateSnapshot(left.id, { ...left.snapshot, attemptKey: undefined, openOrder: open ?? undefined });
      return ord;
    }
    // The order exists now (or is queued): any other order from this cart is a new attempt.
    saleAttemptKeyRef.current = '';
    rememberOpenOrder(open);
    setFiredCourses(0);
    setCurrentOrderCourses([...new Set(cart.map((i) => (i.courseNumber ?? 0) as CourseValue).filter((c) => c > 0))].sort() as CourseValue[]);
    showCurrentOrder(ord, data);
    return ord;
  };

  // Read the cart's open order as the server has it now. `state` is null when it cannot be read.
  const readOpenOrder = async (open: OpenOrder): Promise<{ open: OpenOrder; state: OpenOrderState | null; order?: any }> => {
    let current = open;
    if (open.offline) {
      const { getOfflineOrderByLocalId } = await import('@/lib/db/pos-db');
      const row = await getOfflineOrderByLocalId(open.orderId).catch(() => undefined);
      if (!row?.server_order_id) return { open, state: null };
      // It has synced since: charge the server's order.
      current = { ...open, orderId: row.server_order_id, orderNumber: row.server_order_number ?? '', offline: false };
    }
    if (!isEffectivelyOnline()) return { open: current, state: null };
    try {
      const order = await apiClient.get<any>(
        `/api/v1/${pageTenantId}/pos/orders/${current.orderId}`, undefined, { timeout: 6000, suppressErrorToast: true },
      );
      return { open: current, order, state: { status: order.status, total: order.total_amount ?? 0, paid: order.paid_total ?? 0 } };
    } catch (e: any) {
      const gone = e?.response?.status === 404;
      return { open: current, state: gone ? { status: 'deleted', total: 0, paid: 0 } : null };
    }
  };

  // Decide what charging (or parking) this cart does when an order was already made for it. 'stop'
  // means the cashier has been told what to do and nothing more should happen.
  const resolveOpenOrder = async (signature: string, opts?: { park?: boolean }): Promise<
    { kind: 'create'; replaces?: string } | { kind: 'reuse'; order: CreatedOrder } | { kind: 'stop' }
  > => {
    if (!openOrderRef.current) return { kind: 'create' };
    const { open, state, order } = await readOpenOrder(openOrderRef.current);
    const step = nextStepForOpenOrder(open, signature, state);
    const ord: CreatedOrder = {
      orderId: open.orderId, orderNumber: open.orderNumber, offline: !!open.offline,
      due: state ? balanceDue({ total_amount: state.total, paid_total: state.paid }) : undefined,
    };
    const label = open.orderNumber ? `#${open.orderNumber}` : 'This sale';
    switch (step.action) {
      case 'create':
        rememberOpenOrder(null);
        return { kind: 'create' };
      case 'replace':
        // pos-api voids the earlier order, except a bill the kitchen already has when this user may
        // not void: that still takes a manager.
        if (state?.status === 'open' && !can(P.ORDERS_VOID_SELF)) {
          toast.warning(`${label} was already sent with the earlier items. Ask a manager to void it.`, { duration: 15_000 });
        }
        return { kind: 'create', replaces: open.clientReference };
      case 'reuse':
        rememberOpenOrder(open);
        showCurrentOrder(ord, order);
        return { kind: 'reuse', order: ord };
      case 'collect_balance':
        rememberOpenOrder(open);
        if (opts?.park && open.signature === signature) return { kind: 'reuse', order: ord };
        showCurrentOrder(ord, order);
        handleBalanceDue(ord, step.due);
        return { kind: 'stop' };
      case 'already_paid':
        if (step.sameCart) {
          toast.info(`The payment for ${label} had already come through.`);
          void handlePaymentConfirmed(ord);
        } else {
          toast.error(`${label} for this cart is already paid. Do not charge these items again. Press Cancel, then ring up only what was added.`, { duration: 20_000 });
        }
        return { kind: 'stop' };
    }
  };

  // An order still owes money: collect it on that order. Also reached when the server priced the
  // order higher than the cart shows, before any money is taken.
  const handleBalanceDue = (ord: CreatedOrder, due: number) => {
    const label = ord.orderNumber ? `Order #${ord.orderNumber}` : 'This sale';
    const currency = (posSettings as any)?.currency ?? 'KES';
    toast.warning(
      due > total + 0.01
        ? `${label} comes to ${formatCurrency(due, currency)}, not ${formatCurrency(total, currency)}. Collect ${formatCurrency(due, currency)}, or close this and correct the sale.`
        : `${label} still owes ${formatCurrency(due, currency)}. Collect it here. The sale is saved, so do not ring it up again.`,
      { duration: 15_000 },
    );
    setResumeTotal(due);
    setCartOpen(false);
    setPaymentOpen(true);
  };

  const handlePlaceOrder = () => {
    if (cart.length === 0) return;
    // Re-entrancy guard: this is reachable both from a button (whose disabled state a caller may
    // forget to wire — see handlePark's identical fix today) AND from the retail keyboard-first
    // checkout shortcut (Enter key, below), which bypasses every button's disabled state entirely.
    // Without this, a fast cashier pressing Enter twice fires two independent create/add-lines
    // requests, each with its own client_reference — the exact mechanism behind the duplicate
    // orders found live (000237/000238, 000135/000137).
    if (isAddToBill && billOrderId ? addOrderLines.isPending : createOrder.isPending || orderStepRef.current) return;

    // Add-to-bill mode: append lines to existing order
    if (isAddToBill && billOrderId) {
      // Snapshot the just-added lines BEFORE clearCart() — they are the delta chit's content.
      const addedLines = [...cart];
      addOrderLines.mutate(
        { orderId: billOrderId, lines: orderLines, clientReference: saleAttemptKey() },
        {
          onSuccess: (res: any) => {
            // Delta kitchen/bar chit for ONLY the added items. When a Local Print Agent is
            // online the SERVER queue prints it (enqueueStationTicketsForLines); this client
            // silent path covers agent-less outlets so stations never miss an add-to-bill —
            // the gap behind the "chef re-fired the whole bill" incident.
            if (res?.offline) {
              // The bill may itself still be queued on this device, in which case billOrderId is
              // its local id: label it the same "Offline XXXXXX" way as its first chit.
              void import('@/lib/db/pos-db')
                .then(({ getOfflineOrderByLocalId }) => getOfflineOrderByLocalId(billOrderId))
                .catch(() => undefined)
                .then((local) => {
                  const label = local
                    ? (local.server_order_number ? local.server_order_number : offlineOrderLabel(billOrderId))
                    : billOrderId.slice(0, 8);
                  printStationTicketsForLines(addedLines, 'ADDITIONAL ITEMS', label);
                });
            } else {
              printStationTicketsForLines(addedLines, 'ADDITIONAL ITEMS', billOrderId.slice(0, 8));
            }
            clearCart();
            setCartOpen(false);
            setOrderPlacedId(billOrderId);
            setOrderPlacedNumber('');
            setOrderPlacedOpen(true);
          },
          onError: async (e) => {
            // A definite refusal: the corrected resend is a new batch.
            saleAttemptKeyRef.current = '';
            toast.error(await apiErrorMessage(e, 'Failed to add items to bill. Please try again.'));
          },
        }
      );
      return;
    }

    const jobError = jobValidationError();
    if (jobError) {
      toast.error(jobError);
      return;
    }

    // Hospitality: enforce order type selection before placing
    if (isHospitality && !orderSubtype) {
      toast.error('Please select Dine-In or Takeaway before placing the order.');
      return;
    }
    if (isHospitality && orderSubtype === 'dine_in' && !tableId) {
      toast.error('Please select a table first.');
      router.push(`/${orgSlug}/tables`);
      return;
    }

    const sale = salePayload();
    const signature = saleSignature(sale);
    const tabId = saleSessions.activeId;
    const placed = (ord: CreatedOrder) => {
      setCartOpen(false);
      // Dine-in: show OrderPlacedDialog (handles logout on OK/print)
      if (orderSubtype === 'dine_in') {
        clearCart();
        setOrderPlacedId(ord.orderId);
        setOrderPlacedNumber(ord.orderNumber);
        setOrderPlacedOpen(true);
        return;
      }
      setPaymentOpen(true);
    };
    let replaces: string | undefined;
    // place() is retryable with a manager approval_token when the discount exceeds
    // the outlet's limit (backend returns 422).
    const place = (approval?: { approvalToken?: string; code?: string }, separateBill = false) => {
      const clientReference = saleAttemptKey();
      createOrder.mutate(
      {
        ...sale,
        clientReference,
        replacesClientReference: replaces,
        approvalToken: approval?.approvalToken,
        approvalCode: approval?.code,
        metadata: separateBill ? { ...(sale.metadata ?? {}), separate_bill: true } : sale.metadata,
      },
      {
        onSuccess: (data: any) => placed(adoptCreatedOrder(data, { clientReference, signature, tabId })),
        onError: async (err: any) => {
          const status = err?.response?.status;
          const data = err?.response?.data ?? {};
          // Over-limit discount or price override → require a manager step-up, then retry.
          if (status === 422 && data.approval_required) {
            setPendingApprovalAction(data.action || 'order.discount_override');
            return;
          }
          // The table already has an open bill: offer to add to it (the default) or, when the
          // outlet allows it, open a separate bill. Nothing was created, so the key is kept.
          const conflict = tableConflictFrom(err);
          if (conflict) {
            const addToExisting = () => {
              const qs = new URLSearchParams({
                table_id: tableId,
                table_name: tableName,
                order_id: conflict.existingOrderId,
                covers: String(coversParam),
                mode: 'add_to_bill',
              });
              router.push(`/${orgSlug}/order?${qs.toString()}`);
              toast.info(`Now adding to bill #${conflict.existingOrderNumber}. Press Send again to add these items.`);
            };
            toast.warning(`${tableName || 'This table'} already has an open bill #${conflict.existingOrderNumber}.`, {
              duration: 20_000,
              action: { label: 'Add to that bill', onClick: addToExisting },
              cancel: conflict.guardMode === 'warn'
                ? { label: 'Separate bill', onClick: () => place(approval, true) }
                : undefined,
            });
            return;
          }
          saleAttemptKeyRef.current = '';
          toast.error(await apiErrorMessage(err, 'Failed to create order. Please try again.'));
        },
      });
    };
    placeWithDiscountApprovalRef.current = place;
    orderStepRef.current = true;
    void resolveOpenOrder(signature)
      .then((next) => {
        if (next.kind === 'stop') return;
        if (next.kind === 'reuse') {
          placed(next.order);
          return;
        }
        replaces = next.replaces;
        place();
      })
      .finally(() => { orderStepRef.current = false; });
  };

  // Confirm a manager approval (discount / price override / adjustment) and retry the order.
  // Accepts either a live step-up token or a manager-generated one-time code (ApprovalResult).
  // Two independent order-creation paths can be pending: the older handlePlaceOrder flow
  // (placeWithDiscountApprovalRef) and the inline/GoDigital payment bar's createOrderAsync
  // (pendingCreateOrderResolveRef) — only one is ever active at a time in practice, so the
  // create-order-async one is checked first and, if present, wins.
  const confirmApproval = (approval: { approvalToken?: string; code?: string }) => {
    setPendingApprovalAction(null);
    if (pendingCreateOrderResolveRef.current) {
      const resolve = pendingCreateOrderResolveRef.current;
      pendingCreateOrderResolveRef.current = null;
      // Chains correctly even if this retry ALSO 422s: createOrderAsync would return another
      // pending promise, and resolve(that) just waits for it before settling the original one.
      createOrderAsync(approval).then(resolve);
      return;
    }
    placeWithDiscountApprovalRef.current?.(approval);
  };

  // Dismiss without approving — a pending createOrderAsync() caller must still settle (with
  // null) or its awaiter (e.g. the tender-confirm bar) would spin forever.
  const cancelApproval = () => {
    setPendingApprovalAction(null);
    if (pendingCreateOrderResolveRef.current) {
      const resolve = pendingCreateOrderResolveRef.current;
      pendingCreateOrderResolveRef.current = null;
      resolve(null);
    }
  };

  // Override a cart line's unit price (2026-07-18 policy revision): managers/admins
  // (pos.orders.manage) set any price silently. Everyone else may sell AT or ABOVE the
  // preset freely (allow_price_above_base), and may now ENTER a below-preset price too —
  // the outlet policy decides what happens at placement: require_approval_below_base ON
  // (default) → the server 422s and the manager-approval dialog (price.override) collects
  // a step-up; OFF → free markdowns. So the till no longer clamps below-preset entries;
  // enforcement is fully server-side. The preset is recorded as originalPrice so the
  // backend can audit/gate markdowns (price.override).
  //
  // 2026-07-27 FIX: this used to also clamp to `item.maxSellingPrice` — but that field is
  // the inventory-side item.max_selling_price GUARDRAIL, which for most GOODS (anything
  // without its own pricing-tier row) IS the item's own default/catalog price (inventory-api's
  // effectivePrice() falls back to it directly). Clamping to it here silently reverted EVERY
  // markup attempt straight back to the original price for such items — for ANY role,
  // including managers/admins, since the clamp ran unconditionally. The guardrail is already
  // enforced correctly server-side (orders.go min/max band gate): managers bypass it, and
  // non-managers get the exact same price.override 422 → ApprovalDialog step-up as a
  // below-base markdown. min_selling_price already worked this way (metadata-only, no local
  // clamp) — max_selling_price now matches it for consistency.
  const setLinePrice = (index: number, newPrice: number, reason: string) => {
    setCart((prev) => prev.map((it, i) => {
      if (i !== index) return it;
      const original = it.originalPrice ?? it.price;
      const next = Math.round(Math.max(0, newPrice) * 100) / 100;
      // The stored unitDiscount is deliberately KEPT: a direct price/line-total edit re-bases
      // the price around the same discount value instead of clearing it.
      return { ...it, price: next, originalPrice: original, overrideReason: reason };
    }));
    setPriceEditIndex(null);
  };

  // Set/replace a line's sticky per-unit discount. Keeps the BASE price (price + old
  // discount) and lowers the effective price by the new discount; 0 clears it and returns
  // to the base. A discount that lands below the preset follows the same server-side
  // pricing policy as setLinePrice (approval dialog at placement / free when policy off).
  const setLineDiscount = (index: number, unitDiscount: number) => {
    setCart((prev) => prev.map((it, i) => {
      if (i !== index) return it;
      const original = it.originalPrice ?? it.price;
      const base = it.price + (it.unitDiscount ?? 0);
      // No local max_selling_price clamp here either — see setLinePrice's 2026-07-27 note;
      // the server band-gates it (bypassing managers, approval-dialog for everyone else).
      const next = Math.max(0, Math.round((base - Math.max(0, unitDiscount)) * 100) / 100);
      const applied = Math.round((base - next) * 100) / 100;
      return {
        ...it,
        price: next,
        unitDiscount: applied > 0.004 ? applied : undefined,
        originalPrice: original,
        overrideReason: applied > 0.004 ? 'line discount' : it.overrideReason,
      };
    }));
  };

  // Park the current cart as a draft order (retail orders persist as "draft") and clear the register.
  // opts.onDone runs after a successful park — the multi-cart tab strip uses it to close the tab it
  // just saved to Drafts. (Called via InlinePaymentBar's onClick too, which passes a MouseEvent as
  // `opts`; a MouseEvent has no `onDone`, so the optional call is a safe no-op there.)
  const handlePark = (opts?: { onDone?: () => void }) => {
    if (cart.length === 0) return;
    // Guard at the source, not just the caller: a caller's button may forget to disable itself
    // while this mutation is in flight (the terminal's inline Draft/Quotation buttons did), and a
    // rapid double-click would otherwise fire two independent createOrder calls.
    if (createOrder.isPending || orderStepRef.current) return;
    const sale = salePayload();
    const signature = saleSignature(sale);
    const saved = () => {
      clearCart();
      toast.success('Sale saved to Drafts — resume it any time.');
      opts?.onDone?.();
    };
    let replaces: string | undefined;
    const park = (approval?: { approvalToken?: string; code?: string }) => createOrder.mutate(
      {
        ...sale,
        // A job sheet is sent when the job is created, once its customer and specs are complete.
        metadata: jobProfile ? undefined : sale.metadata,
        clientReference: saleAttemptKey(),
        replacesClientReference: replaces,
        approvalToken: approval?.approvalToken,
        approvalCode: approval?.code,
      },
      {
        onSuccess: saved,
        onError: async (e: any) => {
          const data = e?.response?.data ?? {};
          if (e?.response?.status === 422 && data.approval_required) {
            placeWithDiscountApprovalRef.current = park;
            setPendingApprovalAction(data.action || 'order.discount_override');
            return;
          }
          saleAttemptKeyRef.current = '';
          toast.error(await apiErrorMessage(e, 'Failed to save draft. Please try again.'));
        },
      }
    );
    orderStepRef.current = true;
    void resolveOpenOrder(signature, { park: true })
      .then((next) => {
        if (next.kind === 'stop') return;
        // An unpaid attempt already sits in Drafts for this cart: that is the saved sale.
        if (next.kind === 'reuse') {
          saved();
          return;
        }
        replaces = next.replaces;
        park();
      })
      .finally(() => { orderStepRef.current = false; });
  };

  // Resume a parked (draft) sale: load it as the current order and open its payment modal.
  const handleResumeParked = (order: any) => {
    setCurrentOrderId(order.id);
    setCurrentOrderNumber(order.order_number ?? '');
    setCurrentOrderLines(mapServerLines(order.edges?.lines ?? order.lines ?? []));
    // What is still owed: a part-paid draft must not ask for the full amount again.
    setResumeTotal(balanceDue(order));
    setParkedOpen(false);
    setPaymentOpen(true);
  };

  // Refetch the current order's lines from the server (e.g. after a replace-item changed them
  // under the open split modal) so the modal keeps working against fresh line ids in place.
  const refreshCurrentOrderLines = useCallback(async () => {
    const tenantId = pageTenantId;
    if (!tenantId || !currentOrderId) return;
    try {
      const fresh = await apiClient.get<any>(`/api/v1/${tenantId}/pos/orders/${currentOrderId}`);
      setCurrentOrderLines(mapServerLines(fresh.edges?.lines ?? fresh.lines ?? []));
      if (typeof fresh.total_amount === 'number') setResumeTotal(fresh.total_amount);
    } catch {
      // keep the stale snapshot; list invalidation still refreshes other surfaces
    }
  }, [user, currentOrderId]);

  // Keep the keyboard-checkout ref on the current closure, updated after each render.
  useEffect(() => {
    placeOrderRef.current = handlePlaceOrder;
  });

  // ─── Inline GoDigital payment bar orchestration ─────────────────────────
  // createOrderAsync creates (and returns) the order so the inline bar can settle against it,
  // mirroring handlePlaceOrder's validation. The bar owns the tender; the page owns order creation.
  //
  // 2026-07-27 FIX: this never handled the server's 422 approval_required response (a line
  // below the outlet's minimum price, or an over-limit discount) — it just toasted the raw
  // error and returned null, leaving the cashier stuck on the tender-confirm screen with no
  // way to proceed (the ApprovalDialog retry only existed on the older handlePlaceOrder path,
  // never ported to this newer inline bar). Now it opens the SAME ApprovalDialog
  // (pendingApprovalAction) and keeps the original caller's promise pending until
  // confirmApproval resolves it — settleImmediate's `await ensureOrder()` simply keeps
  // waiting (busy spinner) and continues automatically once a manager approves.
  const createOrderAsync = useCallback(async (approval?: { approvalToken?: string; code?: string }): Promise<CreatedOrder | null> => {
    if (cart.length === 0) return null;
    // Re-entrancy guard, matching handlePlaceOrder's fix above — this is the second, separate
    // order-creation path (used by every inline-bar tender). Its current callers already gate on
    // `busyKey`/`anyBusy` at the button level, but guarding at the source too means a future
    // caller can't reintroduce this class of bug by forgetting to wire that.
    if (createOrder.isPending || orderStepRef.current) return null;
    const jobError = jobValidationError();
    if (jobError) {
      toast.error(jobError);
      return null;
    }
    if (isHospitality && !orderSubtype) {
      toast.error('Please select Dine-In or Takeaway before placing the order.');
      return null;
    }
    if (isHospitality && orderSubtype === 'dine_in' && !tableId) {
      toast.error('Please select a table first.');
      router.push(`/${orgSlug}/tables`);
      return null;
    }
    const sale = salePayload();
    const signature = saleSignature(sale);
    const tabId = saleSessions.activeId;
    orderStepRef.current = true;
    try {
      // A payment for this cart was closed, declined or fell short: carry on with that order.
      const next = await resolveOpenOrder(signature);
      if (next.kind === 'stop') return null;
      if (next.kind === 'reuse') return next.order;
      const clientReference = saleAttemptKey();
      const data: any = await createOrder.mutateAsync({
        ...sale,
        clientReference,
        replacesClientReference: next.replaces,
        approvalToken: approval?.approvalToken,
        approvalCode: approval?.code,
      });
      return adoptCreatedOrder(data, { clientReference, signature, tabId });
    } catch (e: any) {
      const status = e?.response?.status;
      const errData = e?.response?.data ?? {};
      if (status === 422 && errData.approval_required) {
        return new Promise<CreatedOrder | null>((resolve) => {
          pendingCreateOrderResolveRef.current = resolve;
          setPendingApprovalAction(errData.action || 'price.override');
        });
      }
      // Any other refusal created nothing: the corrected resend gets a fresh key.
      saleAttemptKeyRef.current = '';
      toast.error(await apiErrorMessage(e, 'Failed to create order. Please try again.'));
      return null;
    } finally {
      orderStepRef.current = false;
    }
  }, [cart, isHospitality, orderSubtype, tableId, createOrder, router, orgSlug, saleSessions.activeId, salePayload, resolveOpenOrder, adoptCreatedOrder, jobValidationError]);

  // unpaid=true → dine-in send-to-kitchen or COD: show the order-placed dialog (no receipt yet).
  // unpaid=false → tender settled: reuse handlePaymentConfirmed (receipt + table release + reset).
  const handleInlineSettled = useCallback((ord: CreatedOrder, opts?: { unpaid?: boolean }) => {
    if (opts?.unpaid && jobProfile) {
      // Services job created at reception: it is on the production board now. The job-created
      // dialog offers the deposit and the job ticket print; the balance is paid at collection.
      setJobCreated({ orderId: ord.orderId, orderNumber: ord.orderNumber, total });
      clearCart();
      setCartOpen(false);
      return;
    }
    if (opts?.unpaid) {
      // Send-to-Kitchen (dine-in) / COD: print kitchen + bar STATION tickets per the outlet's
      // printer setup. The customer bill is NOT printed here — OrderPlacedDialog owns the bill
      // (server-rendered receipt) so it never prints twice. Shared silent path with add-to-bill's
      // delta chit; skips entirely when a Local Print Agent is online (server queue owns it).
      // An offline bill has no server number yet: label the chit "Offline XXXXXX" so the kitchen
      // knows it is provisional, and the Sync Monitor maps that label to the real number later.
      printStationTicketsForLines(cart, undefined,
        ord.orderNumber || (ord.offline ? offlineOrderLabel(ord.orderId) : ord.orderId.slice(0, 8)));
      clearCart();
      setCartOpen(false);
      setOrderPlacedId(ord.orderId);
      setOrderPlacedNumber(ord.orderNumber);
      setOrderPlacedOpen(true);
      return;
    }
    // Pass the just-settled order through so the receipt fetch uses its id directly (no state race).
    handlePaymentConfirmed(ord);
  }, [handlePaymentConfirmed, cart, printStationTicketsForLines, jobProfile, total]);

  // Multiple Pay → the order already exists (created by the bar) and showCurrentOrder has pointed
  // the split modal at it, with the server's balance as the amount to split.
  const handleInlineSplit = useCallback((_ord: CreatedOrder) => {
    setPaymentOpen(true);
  }, []);

  // Cancel on the payment bar starts a new sale. An order already made for this cart stays unpaid in
  // Drafts, so say so: otherwise staff ring the same sale up again when the customer comes back.
  const cancelSale = () => {
    const open = openOrderRef.current;
    if (open) {
      toast.info(`${open.orderNumber ? `Order #${open.orderNumber}` : 'This sale'} is in Drafts, not paid. Resume it from there if the customer still wants it.`, { duration: 10_000 });
    }
    clearCart();
  };

  // Close the after-payment receipt and, on a shared terminal (auto_logout_after_sale + non-manager
  // operator), log out so the next operator signs in. This is the "made a sale" logout for the
  // immediate-payment (retail/QSR) flow — the dine-in "placed an order" logout is handled earlier
  // by OrderPlacedDialog.
  const handleReceiptClose = useCallback(() => {
    closeReceipt();
    if (autoLogoutAfterSale) {
      router.replace(`/${orgSlug}/pin-login`);
    }
  }, [closeReceipt, autoLogoutAfterSale, orgSlug, router]);

  const value: TerminalContextValue = {
    orgSlug, cfg, isHospitality, isAddToBill, user, outlet, can, taxRate,
    scanInputRef,
    activeCategory, searchQuery, displayMode, setDisplayMode, page, setPage, PAGE_SIZE,
    pickerMode, setPickerMode, activeBrand, brands, handleBrandChange,
    totalItems, totalPages, menuLoading, menuUnavailable, retryMenu, menuItems, filteredItems, categories,
    handleCategoryChange, handleSearchChange, handleSearchKeyDown,
    cart, cartItemCount, subtotal, tax, inclusiveTax, loyaltyDiscount, total,
    happyHourDiscount, happyHour,
    manualDiscount, discountReason, discountOpen, setDiscountOpen, applyDiscount,
    orderTax, orderTaxOpen, setOrderTaxOpen, applyOrderTax,
    charges, chargesTotal, chargesOpen, setChargesOpen, applyCharges, roundOff,
    pendingApprovalAction, setPendingApprovalAction, confirmApproval, cancelApproval,
    priceEditIndex, setPriceEditIndex, setLinePrice, setLineDiscount,
    addItemToCart, handleItemTap, proceedWithItem, handleScaleAddToCart,
    updateQuantity, setLineQuantity, incrementCartLine, removeFromCart, clearCart, bogoFreeFor, updateCourse, setItemSeat,
    pricingProfile, pricingTiers, repricing, repriceCart,
    loyaltyState, setLoyaltyState, customerResetSeq, scaleDeviceId, customerCreditAvailable, loyaltyRedeemInfo,
    orderSubtype, setOrderSubtype, deliveryInfo, setDeliveryInfo, orderOutletID, tableId, tableName,
    saleDate, setSaleDate,
    billOrderTotal,
    handlePlaceOrder, handlePark, handleResumeParked, createOrderAsync,
    handleInlineSettled, handleInlineSplit, handleBalanceDue, cancelSale,
    createOrderPending: createOrder.isPending,
    addOrderLinesPending: addOrderLines.isPending,
    currentOrderId, currentOrderNumber, currentOrderCourses, firedCourses, firingCourse, handleFireCourse,
    paymentOpen, setPaymentOpen, currentOrderLines, refreshCurrentOrderLines, resumeTotal, setResumeTotal, handlePaymentConfirmed,
    expenseOpen, setExpenseOpen, recentOpen, setRecentOpen, registerOpen, setRegisterOpen,
    sellReturnOpen, setSellReturnOpen, calcOpen, setCalcOpen, cartOpen, setCartOpen,
    parkedOpen, setParkedOpen,
    heldItemsOpen, setHeldItemsOpen,
    modifierItem, setModifierItem,
    variantItem, setVariantItem, handleVariantChosen,
    voidOpen, setVoidOpen, voidOrderMutateAsync: voidOrder.mutateAsync, setCurrentOrderId, setCurrentOrderNumber,
    receiptData, receiptOpen, setReceiptOpen, setReceiptData, receiptOrderId,
    orderPlacedOpen, setOrderPlacedOpen, orderPlacedId, orderPlacedNumber,
    pendingOverride, setPendingOverride, markOversoldApproved,
    serialPrompt, setSerialPrompt, serialInput, setSerialInput,
    agePrompt, setAgePrompt,
    posSettings,
    autoLogoutAfterSale,
    handleReceiptClose,
    saleSessions,
    initialSelectedCustomer,
    jobProfile,
    jobDepositPercent: outletServiceProfile.depositPercent,
    jobDraft, setJobDraft, setLineJobSpecs,
    jobCreated, setJobCreated,
  };

  return <TerminalContext.Provider value={value}>{children}</TerminalContext.Provider>;
}
