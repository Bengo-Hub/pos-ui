'use client';

import { toast } from 'sonner';
import {
  Bike, CalendarClock, CheckCircle2, Clock, Globe, Loader2, MapPin, Package, Phone, Repeat, ShieldCheck,
  Store, UserCheck, Utensils, Wallet, XCircle,
} from 'lucide-react';
import { apiErrorMessage } from '@/lib/api/error-message';
import { cn, formatCurrency } from '@/lib/utils';
import {
  activeQuantity, amountDue, dispatchStatus, hasLeftOutlet, isAcceptedForLater, isAwaitingAcceptance, isDeliveryOrder,
  isManualMpesa, isOnlineOrder, isOrderPaid, isOrderReady, openBalance, type PickupOrder, type QueueOrderLine,
} from '@/lib/api/online-orders';
import { useOnlineOrderActions } from '@/hooks/useOnlineOrders';
import { usePermissions, P } from '@/hooks/usePermissions';
import { getActiveTimeZone } from '@/lib/user-timezone';

/** Words the queue uses, which differ between a kitchen and a shop floor. */
export interface QueueVocabulary {
  preparing: string;
  markReady: string;
  pickupTab: string;
  showAccessories: boolean;
}

export const HOSPITALITY_VOCAB: QueueVocabulary = {
  preparing: 'Preparing',
  markReady: 'Ready',
  pickupTab: 'Pickup & Takeaway',
  showAccessories: true,
};

export const RETAIL_VOCAB: QueueVocabulary = {
  preparing: 'To pick & pack',
  markReady: 'Packed & ready',
  pickupTab: 'Click & Collect',
  showAccessories: false,
};

// Rider progress labels. Online deliveries get these from ordering; till deliveries from pos-api's
// logistics subscriber (dispatched, rider_arriving, delivered, delivery_failed, dispatch_cancelled).
const DELIVERY_STATE: Record<string, string> = {
  dispatched: 'Waiting for a rider',
  rider_assigned: 'Rider assigned',
  rider_accepted: 'Rider on the way to you',
  rider_arriving: 'Rider on the way to you',
  en_route_pickup: 'Rider on the way to you',
  arrived_pickup: 'Rider is at the counter',
  picked_up: 'Out for delivery',
  out_for_delivery: 'Out for delivery',
  en_route_dropoff: 'Out for delivery',
  arrived_dropoff: 'Rider at the customer',
  delivered: 'Delivered',
  needs_rider: 'Needs a new rider',
  delivery_failed: 'Delivery failed, send it again',
  dispatch_cancelled: 'Dispatch cancelled, send it again',
};
const DELIVERY_PROBLEM = new Set(['needs_rider', 'delivery_failed', 'dispatch_cancelled']);

function modifierLabels(meta?: Record<string, any>): string[] {
  const raw = meta?.modifiers;
  if (!Array.isArray(raw)) return [];
  return raw
    .map((m: any) => (typeof m === 'string' ? m : m?.option_name ?? m?.name ?? ''))
    .filter(Boolean);
}

function OrderLines({ lines }: { lines?: QueueOrderLine[] }) {
  // Items taken off after ordering must not be packed, so they are not listed.
  const active = (lines ?? []).filter((l) => activeQuantity(l) > 0);
  if (!active.length) return null;
  return (
    <ul className="space-y-1 rounded-lg bg-muted/40 px-3 py-2">
      {active.map((l) => {
        const mods = modifierLabels(l.metadata);
        const notes = l.metadata?.notes as string | undefined;
        return (
          <li key={l.id} className="text-sm">
            <span className="font-semibold">{activeQuantity(l)}×</span> {l.name}
            {(mods.length > 0 || notes) && (
              <span className="block pl-5 text-xs text-muted-foreground">
                {[mods.join(', '), notes].filter(Boolean).join(' | ')}
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function PaymentBadge({ order, currency }: { order: PickupOrder; currency: string }) {
  if (!isOnlineOrder(order)) return null;
  const balance = openBalance(order);
  if (balance > 0) {
    return (
      <span className="rounded-full bg-amber-500/15 px-2.5 py-1 text-xs font-semibold text-amber-700 dark:text-amber-400">
        Paid online · {isDeliveryOrder(order) ? 'rider collects' : 'collect'} {formatCurrency(balance, currency)} more
      </span>
    );
  }
  const method = String(order.metadata?.payment_method ?? '');
  if (isOrderPaid(order)) {
    const via = isManualMpesa(order) ? 'M-Pesa (confirmed)' : method === 'paystack' ? 'card' : method === 'wallet' ? 'wallet' : 'M-Pesa';
    return <span className="rounded-full bg-emerald-500/10 px-2.5 py-1 text-xs font-semibold text-emerald-700 dark:text-emerald-400">Paid online · {via}</span>;
  }
  if (isManualMpesa(order)) {
    return (
      <span className="rounded-full bg-amber-500/15 px-2.5 py-1 text-xs font-semibold text-amber-700 dark:text-amber-400">
        M-Pesa {order.metadata?.mpesa_code} · confirm payment
      </span>
    );
  }
  return (
    <span className="rounded-full bg-amber-500/15 px-2.5 py-1 text-xs font-semibold text-amber-700 dark:text-amber-400">
      {isDeliveryOrder(order) ? 'Pay on delivery' : 'Pay at counter'} · {formatCurrency(amountDue(order), currency)}
    </span>
  );
}

interface CardProps {
  order: PickupOrder;
  currency: string;
  vocab: QueueVocabulary;
  onHandover: (o: PickupOrder) => void;
  onVerify: (o: PickupOrder) => void;
  onReject: (o: PickupOrder) => void;
  onAssignRider: (o: PickupOrder) => void;
  onSettle: (o: PickupOrder) => void;
  onAccessories: (o: PickupOrder) => void;
  onChangeItems: (o: PickupOrder) => void;
}

const btn = 'flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors disabled:opacity-50';

/**
 * OnlineOrderCard is one order in the counter queue. It shows where the order came from, whether it
 * is paid (or what to collect), what is in it, and only the actions that make sense next:
 * mark ready, confirm a manual M-Pesa payment, change items, hand over / deliver, assign a rider, or
 * reject.
 * POS takeaway orders keep the till's own settle flow.
 */
export function OnlineOrderCard({ order, currency, vocab, onHandover, onVerify, onReject, onAssignRider, onSettle, onAccessories, onChangeItems }: CardProps) {
  const { can, canAny } = usePermissions();
  const { markReady, accept } = useOnlineOrderActions();
  const awaiting = isAwaitingAcceptance(order);
  const acceptedForLater = isAcceptedForLater(order);
  const online = isOnlineOrder(order);
  const delivery = isDeliveryOrder(order);
  const paid = isOrderPaid(order);
  const ready = isOrderReady(order);
  // Same gate as the pos-api queue routes: the counter's online-orders permission or order change.
  const manage = canAny([P.ONLINE_ORDERS_CHANGE, P.ORDERS_MANAGE, P.ORDERS_CHANGE]);
  const scheduled = order.metadata?.scheduled_for_label as string | undefined;
  const address = order.metadata?.delivery_address as string | undefined;
  const orderNotes = order.metadata?.order_notes as string | undefined;
  const dispatch = dispatchStatus(order);
  const riderState = DELIVERY_STATE[dispatch];
  const riderAssigned = !!order.metadata?.rider_id;
  const delivered = dispatch === 'delivered';
  const riderName = order.metadata?.rider_name as string | undefined;
  const riderPhone = order.metadata?.rider_phone as string | undefined;
  const codCollected = order.metadata?.cod_collected === true;
  const needsVerify = online && isManualMpesa(order) && !paid && openBalance(order) === 0;
  // ordering takes changes from acceptance until the order leaves the outlet.
  const canChangeItems = online && manage && !awaiting && !hasLeftOutlet(order) && !needsVerify;
  // A till order is settled once it is ready at the counter, or once the rider has delivered it.
  const canSettle = !online && !paid && (ready || delivered) && order.total_amount > 0;

  const accept_ = () =>
    accept.mutate(order.id, {
      onSuccess: () => toast.success(`${order.order_number} accepted${scheduled ? `; it goes to the kitchen before ${scheduled}` : ', sent to the kitchen'}`),
      onError: async (e) => toast.error(await apiErrorMessage(e, 'Could not accept the order')),
    });

  const ready_ = () =>
    markReady.mutate(order.id, {
      onSuccess: () => toast.success(online ? `${order.order_number} ready, customer notified` : `${order.order_number} marked ready`),
      onError: async (e) => toast.error(await apiErrorMessage(e, 'Failed to update status')),
    });

  return (
    <div className={cn(
      'rounded-2xl border bg-card p-4 space-y-3',
      awaiting && !acceptedForLater ? 'border-2 border-primary shadow-lg shadow-primary/10' : needsVerify ? 'border-amber-400/60' : 'border-border',
    )}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <p className="font-bold text-foreground">{order.order_number}</p>
            <span className={cn(
              'inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-bold uppercase',
              online ? 'bg-purple-500/15 text-purple-700 dark:text-purple-300' : 'bg-cyan-500/15 text-cyan-700 dark:text-cyan-300',
            )}>
              {online ? <Globe className="h-3 w-3" /> : <Store className="h-3 w-3" />}
              {online ? 'Online' : 'POS'}
            </span>
            {scheduled && (
              <span className="inline-flex items-center gap-1 rounded-md bg-blue-500/15 px-1.5 py-0.5 text-[10px] font-bold uppercase text-blue-700 dark:text-blue-300">
                <CalendarClock className="h-3 w-3" /> For {scheduled}
              </span>
            )}
          </div>
          {order.customer_name && <p className="mt-0.5 text-sm text-muted-foreground">{order.customer_name}</p>}
          {order.customer_phone && (
            <a href={`tel:${order.customer_phone}`} className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground">
              <Phone className="h-3 w-3" /> {order.customer_phone}
            </a>
          )}
        </div>
        <div className="shrink-0 text-right">
          <span className={cn(
            'rounded-full px-2.5 py-1 text-xs font-semibold',
            awaiting
              ? acceptedForLater ? 'bg-blue-500/10 text-blue-700 dark:text-blue-400' : 'bg-primary text-primary-foreground'
              : ready ? 'bg-green-500/10 text-green-700 dark:text-green-400' : 'bg-blue-500/10 text-blue-700 dark:text-blue-400',
          )}>
            {awaiting ? (acceptedForLater ? `Accepted · for ${scheduled ?? 'later'}` : 'New · accept?') : ready ? 'Ready' : vocab.preparing}
          </span>
          <p className="mt-2 text-xs text-muted-foreground">
            <Clock className="mr-1 inline h-3 w-3" />
            {new Date(order.created_at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', timeZone: getActiveTimeZone() })}
          </p>
        </div>
      </div>

      <OrderLines lines={order.edges?.lines} />
      {orderNotes && <p className="rounded-lg bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">Note: {orderNotes}</p>}
      {delivery && address && (
        <p className="flex items-start gap-1.5 text-xs text-muted-foreground"><MapPin className="mt-0.5 h-3.5 w-3.5 shrink-0" />{address}</p>
      )}
      {delivery && riderState && (
        <div className={cn('flex flex-wrap items-center gap-x-3 gap-y-1 text-xs font-medium', DELIVERY_PROBLEM.has(dispatch) ? 'text-destructive' : 'text-green-700 dark:text-green-400')}>
          <span className="flex items-center gap-1.5"><UserCheck className="h-3.5 w-3.5" /> {riderState}{riderName && !DELIVERY_PROBLEM.has(dispatch) ? ` · ${riderName}` : ''}</span>
          {riderPhone && !DELIVERY_PROBLEM.has(dispatch) && (
            <a href={`tel:${riderPhone}`} className="flex items-center gap-1 text-muted-foreground hover:text-foreground">
              <Phone className="h-3 w-3" /> {riderPhone}
            </a>
          )}
          {order.metadata?.dispatch_reason && DELIVERY_PROBLEM.has(dispatch) && (
            <span className="text-muted-foreground">{String(order.metadata.dispatch_reason)}</span>
          )}
        </div>
      )}
      {!online && delivered && !paid && (
        <p className="rounded-lg bg-amber-500/10 px-3 py-2 text-xs font-medium text-amber-800 dark:text-amber-300">
          {codCollected
            ? `Rider collected ${formatCurrency(Number(order.metadata?.cod_amount_collected ?? order.total_amount), currency)} by ${order.metadata?.cod_method === 'mpesa' ? `M-Pesa ${order.metadata?.cod_reference ?? ''}` : 'cash'}. Settle it here when the rider hands it in.`
            : 'Delivered but not paid yet. Settle it here.'}
        </p>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-sm font-semibold text-foreground">{formatCurrency(Number(order.metadata?.online_grand_total ?? order.total_amount), currency)}</p>
          <PaymentBadge order={order} currency={currency} />
        </div>
        {awaiting ? (
          <div className="flex flex-wrap gap-2">
            {needsVerify && canAny([P.PAYMENTS_ADD, P.ORDERS_CHANGE, P.ORDERS_MANAGE]) && (
              <button onClick={() => onVerify(order)} className={cn(btn, 'bg-amber-500 text-white hover:bg-amber-600')}>
                <ShieldCheck className="h-3.5 w-3.5" /> Confirm M-Pesa
              </button>
            )}
            {!acceptedForLater && manage && (
              <button onClick={accept_} disabled={accept.isPending} className={cn(btn, 'bg-green-600 px-4 text-white hover:bg-green-700')}>
                {accept.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <CheckCircle2 className="h-3.5 w-3.5" />} Accept
              </button>
            )}
            {manage && (
              <button onClick={() => onReject(order)} className={cn(btn, 'text-destructive hover:bg-destructive/10')}>
                <XCircle className="h-3.5 w-3.5" /> Reject
              </button>
            )}
          </div>
        ) : (
        <div className="flex flex-wrap gap-2">
          {!online && !paid && vocab.showAccessories && can(P.ORDERS_ADD) && (
            <button onClick={() => onAccessories(order)} className={cn(btn, 'border border-border hover:bg-accent')}>
              <Utensils className="h-3.5 w-3.5" /> Accessories
            </button>
          )}
          {!ready && manage && (
            <button onClick={ready_} disabled={markReady.isPending} className={cn(btn, 'bg-green-600 text-white hover:bg-green-700')}>
              {markReady.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <CheckCircle2 className="h-3.5 w-3.5" />} {vocab.markReady}
            </button>
          )}
          {needsVerify && canAny([P.PAYMENTS_ADD, P.ORDERS_CHANGE, P.ORDERS_MANAGE]) && (
            <button onClick={() => onVerify(order)} className={cn(btn, 'bg-amber-500 text-white hover:bg-amber-600')}>
              <ShieldCheck className="h-3.5 w-3.5" /> Confirm M-Pesa
            </button>
          )}
          {canSettle && can(P.PAYMENTS_ADD) && (
            <button onClick={() => onSettle(order)} className={cn(btn, 'bg-primary text-primary-foreground hover:bg-primary/90')}>
              <Wallet className="h-3.5 w-3.5" /> Settle
            </button>
          )}
          {delivery && manage && !hasLeftOutlet(order) && (
            <button onClick={() => onAssignRider(order)} className={cn(btn, 'border border-border hover:bg-accent')}>
              <Bike className="h-3.5 w-3.5" /> {riderAssigned ? 'Reassign rider' : 'Assign rider'}
            </button>
          )}
          {/* A delivery order is delivered only through logistics (the rider's proof of delivery);
              the counter can close it once that has happened, never declare it delivered. */}
          {(delivery ? delivered : ready) && manage && !needsVerify && (online || paid) && (
            <button onClick={() => onHandover(order)} className={cn(btn, 'bg-primary text-primary-foreground hover:bg-primary/90')}>
              <Package className="h-3.5 w-3.5" />
              {delivery ? 'Close order' : online && !paid ? 'Collect & hand over' : 'Hand over'}
            </button>
          )}
          {canChangeItems && (
            <button onClick={() => onChangeItems(order)} className={cn(btn, 'border border-border hover:bg-accent')}>
              <Repeat className="h-3.5 w-3.5" /> Change items
            </button>
          )}
          {online && manage && (
            <button onClick={() => onReject(order)} className={cn(btn, 'text-destructive hover:bg-destructive/10')}>
              <XCircle className="h-3.5 w-3.5" /> Reject
            </button>
          )}
        </div>
        )}
      </div>
    </div>
  );
}
