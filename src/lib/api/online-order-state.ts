/**
 * What an order in the pickup / delivery queue is waiting for: payment, acceptance, the kitchen or
 * the rider. Shared by the queue cards and dialogs. Pure, so node tests cover it.
 */
import type { PickupOrder, QueueOrderLine } from './online-orders';

export const isOnlineOrder = (o: PickupOrder) => !!o.metadata?.online_order_id;
export const isDeliveryOrder = (o: PickupOrder) =>
  o.order_subtype === 'delivery' || o.metadata?.fulfillment_type === 'delivery';
export const isManualMpesa = (o: PickupOrder) => o.metadata?.payment_channel === 'mpesa_manual';
/** A pickup order whose customer must show a collection code. Only its hash is on the order
 *  (metadata.collection_code_hash); the POS never displays the code itself. */
export const needsCollectionCode = (o: PickupOrder) => !!o.metadata?.collection_code_hash && !isDeliveryOrder(o);
/** Waiting for staff to accept it (manual acceptance). A scheduled order accepted early keeps this
 *  status until its prep window but carries metadata.accepted_at. */
export const isAwaitingAcceptance = (o: PickupOrder) => o.status === 'awaiting_acceptance';
export const isAcceptedForLater = (o: PickupOrder) => isAwaitingAcceptance(o) && !!o.metadata?.accepted_at;

/** Units of a line that are still on the order. */
export const activeQuantity = (l: QueueOrderLine) => l.quantity - (l.voided_qty ?? 0);

/** Rider progress on a delivery (metadata.dispatch_status), shared by online and till deliveries. */
export const dispatchStatus = (o: PickupOrder) => String(o.metadata?.dispatch_status ?? '');
/** The rider has the order or has delivered it: it can no longer be reassigned. */
export const hasLeftOutlet = (o: PickupOrder) =>
  ['picked_up', 'out_for_delivery', 'en_route_dropoff', 'arrived_dropoff', 'delivered'].includes(dispatchStatus(o));

const paidOnline = (o: PickupOrder) => o.metadata?.prepaid === true || o.metadata?.payment_status === 'paid';

/** What the customer still pays on an order they paid online and then changed for dearer items.
 *  On a delivery the rider collects it, so nothing is open once the order is delivered. */
export function openBalance(o: PickupOrder): number {
  if (!isOnlineOrder(o) || !paidOnline(o) || dispatchStatus(o) === 'delivered') return 0;
  return Math.max(0, Number(o.metadata?.amount_due ?? 0));
}

/** Paid already: prepaid online, verified manual M-Pesa, or a POS order settled at the till. */
export function isOrderPaid(o: PickupOrder): boolean {
  if (isOnlineOrder(o)) return paidOnline(o) && openBalance(o) === 0;
  // Same rule pos-api applies at handover: till payments cover the total (half-cent tolerance).
  if (typeof o.paid_total === 'number' && o.total_amount > 0) return o.paid_total + 0.005 >= o.total_amount;
  return o.status === 'completed' || o.status === 'paid' || o.metadata?.payment_status === 'paid';
}

/** The kitchen / packing is done and the order waits at the counter. */
export function isOrderReady(o: PickupOrder): boolean {
  return ['pending_payment', 'ready_for_pickup', 'ready', 'completed', 'paid'].includes(o.status);
}

/** Amount to collect on handover for an online order that is not paid yet. */
export function amountDue(o: PickupOrder): number {
  const due = Number(o.metadata?.amount_due ?? 0);
  return due > 0 ? due : Number(o.metadata?.online_grand_total ?? o.total_amount ?? 0);
}
