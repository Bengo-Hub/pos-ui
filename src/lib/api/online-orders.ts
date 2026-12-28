import { apiClient } from './client';
import type { SelectedModifierDetail } from '@/lib/pos/modifiers';

/** One line of an order in the pickup / delivery queue (POSOrderLine as returned by pos-api). */
export interface QueueOrderLine {
  id: string;
  name: string;
  quantity: number;
  /** Units taken off after ordering; the line stays on the bill for the record. */
  voided_qty?: number | null;
  sku?: string;
  metadata?: Record<string, any>;
}

/**
 * QueueOrder is a POS order shown in the online-orders queue: online pickup / delivery orders
 * ingested from the online store, plus POS-native takeaway and delivery orders. Online orders
 * carry metadata.online_order_id and the payment state the counter needs (prepaid, amount_due,
 * payment_channel "mpesa_manual" + mpesa_code for a customer-entered M-Pesa payment).
 */
export interface PickupOrder {
  id: string;
  order_number: string;
  status: string;
  order_subtype?: string;
  customer_name?: string;
  customer_phone?: string;
  total_amount: number;
  /** Sum of completed till payments (pos-api keeps it in step with every payment). */
  paid_total?: number;
  created_at: string;
  metadata?: Record<string, any>;
  edges?: { lines?: QueueOrderLine[] };
}

export type DeliveryOrder = PickupOrder;

/**
 * Rider is a logistics fleet member returned by the riders proxy. pos-api proxies
 * logistics-api GET /fleet/members?status=active, whose response flattens the user
 * identity fields. `id` is the fleet-member id used as `rider_id` when assigning.
 */
export interface Rider {
  id: string;
  first_name?: string;
  last_name?: string;
  phone?: string;
  status?: string;
  driver_code?: string;
  average_rating?: number;
  vehicle_type?: string;
}

export interface CollectPayload {
  /** Confirms the amount due was taken for a pay-on-collection / pay-on-delivery order. */
  cash_collected?: boolean;
  payment_method?: 'cash' | 'mpesa' | 'card';
  /** M-Pesa code when the customer paid the counter or delivery staff by M-Pesa. */
  reference?: string;
  /** 6-digit code the pickup customer shows at the counter. */
  collection_code?: string;
  /** Why the order was handed over without the code (recorded on the order). */
  no_code_reason?: string;
}

/** A swap, drop or addition on a placed online order (the customer called after ordering). */
export interface ItemsChange {
  /** Units to take off, by bill line. */
  remove: { line_id: string; quantity: number }[];
  add: { sku: string; name: string; quantity: number; modifiers?: SelectedModifierDetail[] }[];
}

export interface ItemsChangeConfirm {
  reason: string;
  /** How the customer gets the difference when a paid order becomes cheaper. */
  settlement?: 'refund' | 'store_credit';
  /** The new total the cashier agreed with the customer; pos-api refuses when the price moved. */
  expected_total: number;
  approval_token?: string;
  void_code?: string;
}

export interface ChangedLine {
  line_id: string;
  sku: string;
  name: string;
  quantity: number;
  total_price: number;
}

export interface ItemsChangeResult {
  preview: boolean;
  grand_total: number;
  /** What is still to collect after the change: the balance, or the whole total when unpaid. */
  amount_due: number;
  change: {
    old_total: number;
    new_total: number;
    removed?: ChangedLine[];
    added?: ChangedLine[];
    settlement: {
      kind: 'none' | 'refund' | 'store_credit' | 'collect';
      amount?: number;
      /** refunded, processing, manual_required, failed; or awaiting_payment, paid. */
      status?: string;
      error?: string;
    };
  };
}

/** ordering takes modifiers in the storefront's own field names. */
const changeBody = (change: ItemsChange) => ({
  remove: change.remove,
  add: change.add.map((a) => ({
    ...a,
    modifiers: a.modifiers?.map((m) => ({
      groupId: m.group_id,
      groupName: m.group_name,
      optionId: m.option_id,
      optionName: m.option_name,
      priceAdjustment: m.price_adjustment,
    })),
  })),
});

function onlineBase(tenantID: string) {
  return `/api/v1/${tenantID}/pos/online-orders`;
}

/** Unwrap either a bare array or a { data, total } pagination envelope. */
function unwrapList<T>(res: { data: T[]; total: number } | T[]): T[] {
  return Array.isArray(res) ? res : (res?.data ?? []);
}

export const onlineOrdersApi = {
  /** Pickup queue: online click-and-collect + POS takeaway orders for the active outlet, with lines. */
  listPickup: (tenantID: string, params?: { status?: string }) =>
    apiClient
      .get<{ data: PickupOrder[]; total: number } | PickupOrder[]>(`${onlineBase(tenantID)}/pickup`, { limit: 100, ...params })
      .then((res): PickupOrder[] => unwrapList(res)),

  /** Delivery queue: online AND POS-native delivery orders (order_subtype=delivery), with lines. */
  listDeliveryDispatch: (tenantID: string) =>
    apiClient
      .get<{ data: DeliveryOrder[]; total: number } | DeliveryOrder[]>(`${onlineBase(tenantID)}/dispatch`)
      .then((res): DeliveryOrder[] => unwrapList(res)),

  /** Collection history: collected + uncollected pickup/takeaway/delivery orders. */
  listHistory: (tenantID: string, outcome?: 'collected' | 'uncollected') =>
    apiClient
      .get<{ data: DeliveryOrder[]; total: number } | DeliveryOrder[]>(`${onlineBase(tenantID)}/history`, outcome ? { outcome } : undefined)
      .then((res): DeliveryOrder[] => unwrapList(res)),

  markReady: (tenantID: string, orderID: string) =>
    apiClient.post(`${onlineBase(tenantID)}/${orderID}/ready`, {}),

  markCollected: (tenantID: string, orderID: string, body: CollectPayload = {}) =>
    apiClient.post(`${onlineBase(tenantID)}/${orderID}/collected`, body),

  /** Accept an online order waiting for acceptance; it goes to the kitchen. */
  accept: (tenantID: string, orderID: string) =>
    apiClient.post(`${onlineBase(tenantID)}/${orderID}/accept`, {}),

  /** Reject an online order the outlet cannot fulfil (ordering refunds and notifies the customer). */
  reject: (tenantID: string, orderID: string, reason: string) =>
    apiClient.post(`${onlineBase(tenantID)}/${orderID}/reject`, { reason }),

  /** What a change would cost or give back. Nothing is saved. */
  previewItemsChange: (tenantID: string, orderID: string, change: ItemsChange) =>
    apiClient.post<ItemsChangeResult>(
      `${onlineBase(tenantID)}/${orderID}/items/change`,
      { ...changeBody(change), preview: true },
      { suppressErrorToast: true },
    ),

  /** Make the change. Send the same key again to finish a change whose answer was lost. */
  changeItems: (tenantID: string, orderID: string, change: ItemsChange, confirm: ItemsChangeConfirm, key: string) =>
    apiClient.post<ItemsChangeResult>(
      `${onlineBase(tenantID)}/${orderID}/items/change`,
      { ...changeBody(change), ...confirm },
      { headers: { 'Idempotency-Key': key }, suppressErrorToast: true },
    ),

  /** Confirm a customer's M-Pesa payment to the business Till/Paybill (manual M-Pesa). */
  verifyPayment: (tenantID: string, orderID: string, reference?: string) =>
    apiClient.post(`${onlineBase(tenantID)}/${orderID}/verify-payment`, { reference }),

  /** List active fleet riders available for assignment (proxied from logistics-api). */
  listAvailableRiders: (tenantID: string) =>
    apiClient
      .get<{ data: Rider[]; total: number } | Rider[]>(`${onlineBase(tenantID)}/riders`)
      .then((res): Rider[] => unwrapList(res)),

  /** Assign a rider to a delivery order (delegated to ordering-backend by pos-api). */
  assignRider: (tenantID: string, orderID: string, riderId: string) =>
    apiClient.post(`${onlineBase(tenantID)}/${orderID}/assign-rider`, { rider_id: riderId }),
};

export * from './online-order-state';
