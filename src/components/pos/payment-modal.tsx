'use client';

import { CardMark, CashMark, MpesaLogo, PayHeroLogo, TreasuryPaymentModal } from '@bengo-hub/shared-ui-lib';
import { cn } from '@/lib/utils';
import { C2BPaymentMatcher } from '@/components/pos/c2b-payment-matcher';
import {
  Banknote,
  Building2,
  CheckCircle2,
  Clock,
  Coins,
  CreditCard,
  Gift,
  Sparkles,
  Hash,
  Loader2,
  NotebookPen,
  Smartphone,
  Wallet,
  WifiOff,
  X,
  XCircle,
  Zap,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { useCreatePaymentIntent, type PaymentIntentResult } from '@/hooks/usePOS';
import { shortfall } from '@/lib/pos/open-order';
import { usePOSSettings } from '@/hooks/usePOSSettings';
import { formatCurrency } from '@/lib/utils';
import { useEffectiveOnline } from '@/lib/connectivity';
import { usePaymentStream } from '@/hooks/usePaymentStream';
import { useTenantId } from '@/hooks/useTenantId';
import { queueOfflinePayment as queueOfflinePaymentRecord } from '@/lib/pos/offline-payment';
import { usePOSGateways, usePOSPaymentOptions } from '@/hooks/use-pos-gateways';
import { CreditSaleDetailsModal, type CreditSaleDetails } from '@/components/pos/credit-sale-details-modal';
import { ComplimentarySaleModal } from '@/components/pos/complimentary-sale-modal';
import { ApprovalDialog, type ApprovalResult } from '@/components/pos/approval-dialog';
import { useHotelRooms } from '@/hooks/useHotel';
import type { Room } from '@/lib/api/hotel';
import { useRedeemToOrder } from '@/hooks/useLoyalty';
import {
  canRedeemLoyaltyFor, loyaltyPointsToRedeem, payheroSublabel, payheroRails, isValidManualCode, isValidPaymentLabel,
  normalizeManualCode, manualCodePayToLine, outletOffersNetwork, roomChargeIntent, newRoomChargeAttemptKey, MANUAL_CODE_TENDERS, OTHER_REF_MAX, PAYMENT_LABEL_MAX,
  mpesaCodePlacement, type LoyaltyRedeemInfo, type ManualCodeMethod,
} from '@/lib/pos/terminal-actions';
import { useSubscription } from '@/hooks/use-subscription';

export interface POSPaymentModalProps {
  open: boolean;
  onClose: () => void;
  orderId: string;
  orderNumber: string;
  total: number;
  tenantSlug: string;
  tenderId?: string;
  customerEmail?: string;
  isHospitality?: boolean;
  allowedMethods?: string;
  /** Attached customer's usable stored credit (KES, from useClientCredit's balance_due) — shows
   *  the "Apply Credit" tender when > 0. Undefined/0 hides it (no customer, or no credit held). */
  customerCreditAvailable?: number;
  /** Attached customer's live loyalty account + program terms — shows "Redeem Points" when its
   *  points can fully cover THIS modal's `total` (a split-line amount or the whole order). */
  loyaltyAccount?: LoyaltyRedeemInfo | null;
  /** `total` is only a part of the bill (one line of a split, a deposit), so a balance left after it
   *  is expected. Without this a payment that leaves a balance keeps the window open to collect it. */
  partPayment?: boolean;
  /** The payment did not cover the bill and this is what is left. Only without `partPayment`. */
  onBalanceDue?: (due: number) => void;
  /** Called on a successful payment. `method` is the tender used (cash | mpesa_manual |
   *  mtn_momo_manual | airtel_money_manual | other_manual | mpesa | card | card_manual | wallet |
   *  on_account | room_charge) so a split portion can record how it was paid. `due` is what the
   *  server says the order still owes, 0 when settled or not known yet (online, offline). */
  onPaymentConfirmed: (method?: string, due?: number) => void;
}

type ModalStep =
  | 'select'
  | 'cash'
  | 'manual'
  | 'other'
  | 'card_pdq'
  | 'c2b'
  | 'treasury'
  | 'room_select'
  | 'room_confirm'
  | 'confirmed'
  | 'offline_queued'
  | 'failed';

export function POSPaymentModal({
  open,
  onClose,
  orderId,
  orderNumber,
  total,
  tenantSlug,
  tenderId = '00000000-0000-0000-0000-000000000000',
  customerEmail,
  isHospitality = false,
  allowedMethods,
  customerCreditAvailable,
  loyaltyAccount,
  partPayment = false,
  onBalanceDue,
  onPaymentConfirmed,
}: POSPaymentModalProps) {
  // What a payment that fell short left on the bill; null until that happens.
  const [balance, setBalance] = useState<number | null>(null);
  const roundedTotal = Math.ceil(balance ?? total);
  const redeemToOrder = useRedeemToOrder(loyaltyAccount?.accountId ?? '');
  const { data: posSettings } = usePOSSettings();
  const currency = (posSettings as any)?.currency ?? 'KES';
  const fmt = (n: number) => formatCurrency(n, currency);

  const [step, setStep] = useState<ModalStep>('select');
  const [cashTendered, setCashTendered] = useState('');
  const [manualRef, setManualRef] = useState('');
  // Which code tender the 'manual' step captures (M-Pesa, MTN MoMo or Airtel Money).
  const [manualMethod, setManualMethod] = useState<ManualCodeMethod>('mpesa_manual');
  // The Other tender's label (how the customer paid). Its optional reference reuses manualRef.
  const [otherLabel, setOtherLabel] = useState('');
  const [cardRef, setCardRef] = useState('');
  const [intentId, setIntentId] = useState('');
  const [initiateUrl, setInitiateUrl] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const [selectedRoom, setSelectedRoom] = useState<Room | null>(null);
  const [roomSearch, setRoomSearch] = useState('');
  const [creditDetailsOpen, setCreditDetailsOpen] = useState(false);
  const [complimentaryReasonOpen, setComplimentaryReasonOpen] = useState(false);
  const [complimentaryApprovalOpen, setComplimentaryApprovalOpen] = useState(false);
  const [pendingComplimentaryReason, setPendingComplimentaryReason] = useState('');

  const createIntent = useCreatePaymentIntent();
  const isOnline = useEffectiveOnline();
  const { data: gateways } = usePOSGateways(currency);
  // The tenant's payment ladder. While an online gateway is live the online payments lead and the
  // M-Pesa code is a fallback, shown once an online attempt failed or was closed without paying
  // (or standalone when the ladder says so). Unknown or offline keeps the old layout.
  const { data: paymentOptions } = usePOSPaymentOptions(currency);
  const [ladderOpen, setLadderOpen] = useState(false);
  const codePlacement = mpesaCodePlacement(paymentOptions, isOnline);
  const ladderPrimary = isOnline && paymentOptions?.source !== 'unknown' ? paymentOptions?.primary ?? [] : [];
  const onlineLeads = ladderPrimary.length > 0;
  const showCodeFallback = codePlacement === 'ladder' && ladderOpen;
  // Online badge order follows the ladder's primary list; badges it does not name keep their place.
  const onlineRank = (key: string) => {
    const i = ladderPrimary.indexOf(key);
    return i === -1 ? ladderPrimary.length : i;
  };
  // Pay-page methods for the current gateway handoff (overrides the allowedMethods prop).
  const [handoffMethods, setHandoffMethods] = useState<string | undefined>(undefined);
  // C2B "Simulate" trigger (sandbox testing aid) shows for the demo tenant only.
  const { isDemo, hasFeature } = useSubscription();
  // Room charge needs the hotel module on the plan; without it there are no rooms to charge and
  // the rooms call is a 403 (the "Subscription limit reached" toast on every Multiple Pay open).
  const canChargeRoom = isHospitality && hasFeature('hotel_module');

  // SSE-based payment detection: fires as soon as pos-api records the payment,
  // eliminating polling latency for M-Pesa STK push confirmations.
  const { status: streamStatus } = usePaymentStream(step === 'treasury' ? orderId : null);
  useEffect(() => {
    if (streamStatus === 'paid' && step === 'treasury') {
      setStep('confirmed');
      onPaymentConfirmed(methodRef.current);
    }
  }, [streamStatus, step, onPaymentConfirmed]);
  const { data: occupiedRooms = [], isLoading: roomsLoading } = useHotelRooms(
    'occupied',
    canChargeRoom && step === 'room_select',
  );

  // The tenant the page names; pos-api paths use its UUID, never the signed-in user's slug.
  const pageTenantId = useTenantId() ?? '';

  // The tender method of the most recent payment, reported back to the splitter via
  // onPaymentConfirmed(method) so each split portion records how it was paid. A ref (not state)
  // so the async treasury/SSE confirmation path reads the latest value without re-renders.
  const methodRef = useRef<string>('');
  // One Charge to Room attempt per opening of this modal: a retry after an error reuses it, so a
  // charge whose response was lost is not posted twice; the next portion of a split gets a new one.
  const roomAttemptRef = useRef<string>(newRoomChargeAttemptKey());

  // M-Pesa C2B (customer paid the till directly): the shared C2BPaymentMatcher owns the active
  // query/timeout/claim flow — this just reacts to its onClaimed callback.
  const handleC2BClaimed = useCallback(() => {
    methodRef.current = 'mpesa';
    setStep('confirmed');
    onPaymentConfirmed('mpesa');
  }, [onPaymentConfirmed]);

  useEffect(() => {
    if (open) {
      setBalance(null);
      setStep('select');
      setCashTendered('');
      setManualRef('');
      setManualMethod('mpesa_manual');
      setOtherLabel('');
      setCardRef('');
      setIntentId('');
      setInitiateUrl('');
      setErrorMsg('');
      setSelectedRoom(null);
      setRoomSearch('');
      roomAttemptRef.current = newRoomChargeAttemptKey();
      setCreditDetailsOpen(false);
      setComplimentaryReasonOpen(false);
      setComplimentaryApprovalOpen(false);
      setPendingComplimentaryReason('');
      setLadderOpen(false);
    }
  }, [open, orderId]);

  // The server took the payment. Settled, or only part of the bill as asked: done. Otherwise the
  // sale is still open, so stay here and collect the rest on the same order. Showing it as settled
  // left part-paid sales in Drafts, and staff rang them up again.
  const settle = useCallback((res?: Pick<PaymentIntentResult, 'order_status' | 'outstanding'> & { is_cash?: boolean }) => {
    const due = shortfall(res);
    if (due > 0 && !partPayment) {
      toast.warning(
        `Order #${orderNumber} still owes ${formatCurrency(due, currency)}. Collect it here. The sale is saved, so do not ring it up again.`,
        { duration: 15_000 },
      );
      setBalance(due);
      setCashTendered('');
      setManualRef('');
      setOtherLabel('');
      setCardRef('');
      setSelectedRoom(null);
      roomAttemptRef.current = newRoomChargeAttemptKey();
      setStep('select');
      onBalanceDue?.(due);
      return;
    }
    setStep('confirmed');
    onPaymentConfirmed(methodRef.current, due);
  }, [partPayment, orderNumber, currency, onBalanceDue, onPaymentConfirmed]);

  // Queue an offline payment via the shared queueOfflinePaymentRecord (see [[offline-payment.ts]]).
  const queueOfflinePayment = useCallback(
    (method: string, externalRef?: string, amountTendered?: number, paymentLabel?: string) =>
      queueOfflinePaymentRecord({ orderId, tenderId, method, amount: roundedTotal, currency, tenantSlug, tenantId: pageTenantId, externalRef, amountTendered, paymentLabel }),
    [orderId, tenderId, roundedTotal, currency, tenantSlug, pageTenantId],
  );

  const handleCashConfirm = useCallback(async () => {
    methodRef.current = 'cash';
    const tendered = parseFloat(cashTendered) || roundedTotal;
    if (tendered < roundedTotal) return;

    if (!isOnline) {
      try {
        await queueOfflinePayment('cash', undefined, tendered);
        setStep('offline_queued');
        onPaymentConfirmed(methodRef.current);
      } catch {
        setErrorMsg('Failed to save offline payment. Please try again.');
        setStep('failed');
      }
      return;
    }

    createIntent.mutate(
      { orderId, tenderMethod: 'cash', amount: roundedTotal, tenderId, amountTendered: tendered },
      {
        onSuccess: settle,
        onError: async (err: any) => {
          // Write-behind on weak wifi: cash settles at the till, so a NETWORK failure queues
          // the capture (replay is idempotent) instead of stranding a paid customer.
          const { isNetworkShapedError } = await import('@/lib/connectivity');
          if (isNetworkShapedError(err)) {
            try {
              await queueOfflinePayment('cash', undefined, tendered);
              setStep('offline_queued');
              onPaymentConfirmed(methodRef.current);
              return;
            } catch { /* fall through to the error state */ }
          }
          setErrorMsg(err?.message ?? 'Cash payment failed. Please try again.');
          setStep('failed');
        },
      }
    );
  }, [cashTendered, roundedTotal, orderId, tenderId, tenantSlug, isOnline, createIntent, onPaymentConfirmed, settle, queueOfflinePayment]);

  // "M-Pesa Code" tender: standalone, cashier-trust entry (NOT the C2B matcher's manual-code
  // fallback, which instead verifies the code against the real treasury C2B inbox — see
  // c2b-payment-matcher.tsx). This one intentionally never queries M-Pesa: the customer paid via
  // Paybill/Till and the cashier sights + types the SMS confirmation code as-is. Recorded as
  // 'mpesa_manual' (NOT the old bare 'manual', which every method breakdown rendered as an
  // unexplained "manual" bucket — pos-api still accepts the legacy string from queued offline
  // payments and canonicalizes it).
  // MTN MoMo Code and Airtel Money Code work the same way, recorded as mtn_momo_manual and
  // airtel_money_manual; their codes must match the pos-api format before Confirm is enabled.
  // The Other tender also comes through here with a label and an optional reference.
  const settleManualTender = useCallback(async (method: string, code: string | undefined, paymentLabel?: string) => {
    methodRef.current = method;
    const network = method === 'other_manual' ? 'payment' : `${MANUAL_CODE_TENDERS[method as ManualCodeMethod]?.network ?? 'M-Pesa'} code`;

    if (!isOnline) {
      try {
        await queueOfflinePayment(method, code, undefined, paymentLabel);
        setStep('offline_queued');
        onPaymentConfirmed(methodRef.current);
      } catch {
        setErrorMsg('Failed to save offline payment. Please try again.');
        setStep('failed');
      }
      return;
    }

    createIntent.mutate(
      { orderId, tenderMethod: method, amount: roundedTotal, externalRef: code, tenderId, paymentLabel },
      {
        onSuccess: settle,
        onError: async (err: any) => {
          // The cashier already sighted the code, so a NETWORK failure queues the
          // capture (checked on sync) instead of stranding the sale.
          const { isNetworkShapedError } = await import('@/lib/connectivity');
          if (isNetworkShapedError(err)) {
            try {
              await queueOfflinePayment(method, code, undefined, paymentLabel);
              setStep('offline_queued');
              onPaymentConfirmed(methodRef.current);
              return;
            } catch { /* fall through to the error state */ }
          }
          setErrorMsg(err?.message ?? `Could not record the ${network}. Please check and try again.`);
          setStep('failed');
        },
      }
    );
  }, [roundedTotal, orderId, tenderId, isOnline, createIntent, onPaymentConfirmed, settle, queueOfflinePayment]);

  const handleManualConfirm = useCallback(async () => {
    if (!isValidManualCode(manualMethod, manualRef)) return;
    const code = manualMethod === 'mpesa_manual' ? manualRef.trim() : normalizeManualCode(manualRef);
    await settleManualTender(manualMethod, code);
  }, [manualRef, manualMethod, settleManualTender]);

  const handleOtherConfirm = useCallback(async () => {
    if (!isValidPaymentLabel(otherLabel)) return;
    await settleManualTender('other_manual', manualRef.trim() || undefined, otherLabel.trim());
  }, [otherLabel, manualRef, settleManualTender]);

  const openManualStep = useCallback((method: ManualCodeMethod) => {
    setManualMethod(method);
    setManualRef('');
    setStep('manual');
  }, []);

  // Card / PDQ: the standalone card terminal already approved the swipe, so it settles immediately
  // like cash (treasury records it as card_manual). Optional approval/reference code is captured.
  const handleCardManualConfirm = useCallback(() => {
    methodRef.current = 'card_manual';
    createIntent.mutate(
      { orderId, tenderMethod: 'card_manual', amount: roundedTotal, externalRef: cardRef.trim() || undefined, tenderId },
      {
        onSuccess: settle,
        onError: async (err: any) => {
          // The standalone PDQ already approved the swipe — a NETWORK failure queues the record.
          const { isNetworkShapedError } = await import('@/lib/connectivity');
          if (isNetworkShapedError(err)) {
            try {
              await queueOfflinePayment('card_manual', cardRef.trim() || undefined);
              setStep('offline_queued');
              onPaymentConfirmed(methodRef.current);
              return;
            } catch { /* fall through to the error state */ }
          }
          setErrorMsg(err?.message ?? 'Card payment failed. Please try again.');
          setStep('failed');
        },
      }
    );
  }, [orderId, roundedTotal, cardRef, tenderId, createIntent, onPaymentConfirmed, settle, queueOfflinePayment]);

  const handleDigital = useCallback((method: string, payPageMethods?: string) => {
    methodRef.current = method;
    setHandoffMethods(payPageMethods);
    createIntent.mutate(
      { orderId, tenderMethod: method, amount: roundedTotal, tenderId },
      {
        onSuccess: (data) => {
          setIntentId(data.payment_intent_id);
          setInitiateUrl(data.initiate_url);
          setStep('treasury');
        },
        onError: (err: any) => {
          setErrorMsg(err?.message ?? 'Could not initiate payment. Please try again.');
          setLadderOpen(true);
          setStep('failed');
        },
      }
    );
  }, [orderId, roundedTotal, tenderId, createIntent]);

  // On Account (credit sale): first capture the credit terms (reusable CreditSaleDetailsModal —
  // due date defaults to +30 days, optional notes), then the backend posts to the customer's
  // treasury AR balance (credit limit enforced) and settles the order immediately.
  const handleOnAccount = useCallback(() => setCreditDetailsOpen(true), []);

  const handleOnAccountConfirm = useCallback((details: CreditSaleDetails) => {
    methodRef.current = 'on_account';
    createIntent.mutate(
      {
        orderId, tenderMethod: 'on_account', amount: roundedTotal, tenderId,
        paymentDueDate: details.dueDate, creditNotes: details.notes || undefined,
        applyStoreCredit: details.applyStoreCredit,
      },
      {
        onSuccess: (res) => { setCreditDetailsOpen(false); settle(res); },
        onError: (err: any) => {
          setCreditDetailsOpen(false);
          setErrorMsg((err as { normalizedMessage?: string })?.normalizedMessage ?? err?.message ?? 'Could not charge to account — check the customer and their credit limit.');
          setStep('failed');
        },
      }
    );
  }, [orderId, roundedTotal, tenderId, createIntent, settle]);

  // Store credit (customer_credit): settles from the customer's EXISTING stored credit (a
  // negative treasury AR balance_due, e.g. from an over-return) — nothing to capture (no ref,
  // no terms), so it settles immediately like Cash/On Account with no extra step. The `total`
  // this modal represents may be the full order OR a single split-tender portion, so applying
  // partial credit alongside another tender is just "pick this tender for a smaller line" —
  // the server enforces the available-credit cap either way.
  const handleCustomerCredit = useCallback(() => {
    methodRef.current = 'customer_credit';
    createIntent.mutate(
      { orderId, tenderMethod: 'customer_credit', amount: roundedTotal, tenderId },
      {
        onSuccess: settle,
        onError: (err: any) => {
          setErrorMsg((err as { normalizedMessage?: string })?.normalizedMessage ?? err?.message ?? 'Could not apply store credit — check the customer\'s available balance.');
          setStep('failed');
        },
      }
    );
  }, [orderId, roundedTotal, tenderId, createIntent, settle]);

  // Redeem Points ("pay with points"): settles this modal's WHOLE `total` (the full order or a
  // single split-line amount) from the customer's loyalty balance — only enabled when their points
  // fully cover it (canRedeemLoyaltyFor), so a split line is never under-reported as paid.
  const handleRedeemLoyalty = useCallback(() => {
    if (!loyaltyAccount) return;
    methodRef.current = 'loyalty_points';
    redeemToOrder.mutate(
      { points: loyaltyPointsToRedeem(roundedTotal, loyaltyAccount), order_id: orderId },
      {
        onSuccess: settle,
        onError: (err: any) => {
          setErrorMsg(err?.message ?? 'Could not redeem points. Please try again.');
          setStep('failed');
        },
      }
    );
  }, [loyaltyAccount, roundedTotal, orderId, redeemToOrder, settle]);

  // Complimentary (no-charge): reason first, then MANDATORY manager approval every time (scan
  // card, PIN, or a one-time code a manager shared) — unlike Void, there is no self-approve
  // bypass for managers-as-cashier here; the backend hard-requires an approval token/code
  // regardless of the caller's own role, since a comp is a real, unrecovered inventory cost.
  const handleComplimentary = useCallback(() => setComplimentaryReasonOpen(true), []);

  const handleComplimentaryReasonConfirm = useCallback((reason: string) => {
    setPendingComplimentaryReason(reason);
    setComplimentaryReasonOpen(false);
    setComplimentaryApprovalOpen(true);
  }, []);

  const handleComplimentaryApproved = useCallback((approval: ApprovalResult) => {
    setComplimentaryApprovalOpen(false);
    methodRef.current = 'complimentary';
    createIntent.mutate(
      {
        orderId, tenderMethod: 'complimentary', amount: roundedTotal, tenderId,
        reason: pendingComplimentaryReason,
        approvalToken: approval.approvalToken,
        approvalCode: approval.code,
      },
      {
        onSuccess: settle,
        onError: (err: any) => {
          setErrorMsg((err as { normalizedMessage?: string })?.normalizedMessage ?? err?.message ?? 'Could not close the bill as complimentary — check the approval and try again.');
          setStep('failed');
        },
      }
    );
  }, [orderId, roundedTotal, tenderId, createIntent, settle, pendingComplimentaryReason]);

  // Charge to Room: one payment-intent call. pos-api posts the folio line with the payment in one
  // transaction and completes the order, so the sale shows as completed like any settled tender
  // (it used to post the folio line only and leave the order open). Needs the network.
  const handleRoomCharge = useCallback(() => {
    methodRef.current = 'room_charge';
    if (!selectedRoom) return;
    if (!isOnline) {
      setErrorMsg('Charging a room needs a connection. Try again once you are back online.');
      setStep('failed');
      return;
    }
    createIntent.mutate(
      roomChargeIntent(orderId, selectedRoom.id, roundedTotal, tenderId, roomAttemptRef.current),
      {
        onSuccess: settle,
        onError: (err: any) => {
          setErrorMsg((err as { normalizedMessage?: string })?.normalizedMessage ?? err?.message ?? 'Failed to charge the room. Please try again.');
          setStep('failed');
        },
      }
    );
  }, [selectedRoom, isOnline, createIntent, orderId, roundedTotal, tenderId, settle]);

  const change = (parseFloat(cashTendered) || 0) - roundedTotal;

  const filteredRooms = occupiedRooms.filter((r) =>
    !roomSearch ||
    r.room_number.toLowerCase().includes(roomSearch.toLowerCase()) ||
    (r.edges?.guests?.[0]?.guest_name ?? '').toLowerCase().includes(roomSearch.toLowerCase())
  );

  if (!open) return null;

  // Online gateway handoff (M-Pesa STK / Paystack / Wallet): render the treasury pay flow as the
  // SOLE modal — never stacked on top of the settle sheet — so selecting an online method doesn't
  // pop a second blocking modal over this one. On confirm/fail/cancel the step changes and the
  // settle sheet below takes over again (success / failed / back to method select).
  if (step === 'treasury' && intentId) {
    return (
      <TreasuryPaymentModal
        open={true}
        onOpenChange={(isOpen) => { if (!isOpen) { setLadderOpen(true); setStep('select'); } }}
        paymentIntentId={intentId}
        tenantSlug={tenantSlug}
        initiateUrl={initiateUrl}
        amount={roundedTotal}
        currency={currency}
        description={`Order ${orderNumber}`}
        customerEmail={customerEmail}
        allowedMethods={handoffMethods ?? allowedMethods}
        referenceId={orderId}
        referenceType="pos_order"
        onPaymentConfirmed={() => { setStep('confirmed'); onPaymentConfirmed(methodRef.current); }}
        onPaymentFailed={(err) => {
          setErrorMsg(typeof err === 'string' ? err : 'Payment was declined or failed.');
          setLadderOpen(true);
          setStep('failed');
        }}
      />
    );
  }

  return (
    <>
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4">
        <div className="bg-card rounded-2xl w-full max-w-2xl max-h-[92vh] flex flex-col shadow-2xl overflow-hidden">

          {/* ── Purple amount banner ─────────────────────────────────── */}
          <div className="relative bg-gradient-to-br from-violet-600 to-purple-700 px-6 pt-6 pb-5">
            <button
              onClick={onClose}
              className="absolute top-4 right-4 h-8 w-8 rounded-full bg-white/20 flex items-center justify-center hover:bg-white/30 transition-colors"
            >
              <X className="h-4 w-4 text-white" />
            </button>
            <p className="text-white/70 text-xs font-semibold uppercase tracking-widest mb-1">
              {step === 'select' ? 'Settle Bill' :
               step === 'cash' ? 'Cash Payment' :
               step === 'manual' ? MANUAL_CODE_TENDERS[manualMethod].title :
               step === 'other' ? 'Other Payment' :
               step === 'card_pdq' ? 'Card / PDQ' :
               step === 'room_select' || step === 'room_confirm' ? 'Room Charge' :
               step === 'confirmed' ? 'Payment Successful' :
               step === 'offline_queued' ? 'Payment Queued' :
               step === 'failed' ? 'Payment Failed' : 'Payment'}
            </p>
            <p className="text-white text-4xl font-extrabold tabular-nums leading-none">
              {fmt(roundedTotal)}
            </p>
            <p className="text-white/60 text-xs mt-1">{orderNumber}</p>
          </div>

          <div className="flex-1 overflow-y-auto">

            {/* ── Method selection ─────────────────────────────────────── */}
            {step === 'select' && (
              <div className="p-6 flex flex-col gap-5">

                {/* ── Always-available methods (badge pills) ───────────── */}
                {/* With a live online gateway the online payments come first (order 2 vs 1). */}
                <div style={{ order: onlineLeads ? 2 : 1 }}>
                  <p className="text-[10px] font-bold uppercase tracking-widest text-muted-foreground mb-2.5">
                    Always available
                  </p>
                  <div className="flex flex-wrap gap-2.5">
                    <PayBadge
                      icon={<CashMark className="h-8 w-8" />}
                      bare
                      label="Cash"
                      sub="Accept cash"
                      disabled={false}
                      loading={false}
                      onClick={() => { setCashTendered(String(roundedTotal)); setStep('cash'); }}
                    />
                    {codePlacement === 'standalone' && (
                      <PayBadge
                        icon={<Hash className="h-4 w-4" />}
                        color="text-yellow-600"
                        bg="bg-yellow-500/10"
                        label="M-Pesa Code"
                        sub="Enter ref code"
                        disabled={false}
                        loading={false}
                        onClick={() => openManualStep('mpesa_manual')}
                      />
                    )}
                    {/* Only where the outlet has that network's number set (owner, 2026-11-12). */}
                    {outletOffersNetwork('mtn_momo_manual', posSettings) && (
                      <PayBadge
                        icon={<Smartphone className="h-4 w-4" />}
                        color="text-yellow-700"
                        bg="bg-yellow-400/15"
                        label="MTN MoMo Code"
                        sub="Enter MTN code"
                        disabled={false}
                        loading={false}
                        onClick={() => openManualStep('mtn_momo_manual')}
                      />
                    )}
                    {outletOffersNetwork('airtel_money_manual', posSettings) && (
                      <PayBadge
                        icon={<Smartphone className="h-4 w-4" />}
                        color="text-red-600"
                        bg="bg-red-500/10"
                        label="Airtel Money Code"
                        sub="Enter Airtel code"
                        disabled={false}
                        loading={false}
                        onClick={() => openManualStep('airtel_money_manual')}
                      />
                    )}
                    <PayBadge
                      icon={<Banknote className="h-4 w-4" />}
                      color="text-slate-600"
                      bg="bg-slate-500/10"
                      label="Other"
                      sub="Name how they paid"
                      disabled={false}
                      loading={false}
                      onClick={() => { setOtherLabel(''); setManualRef(''); setStep('other'); }}
                    />
                    <PayBadge
                      icon={<CardMark className="h-8 w-8" />}
                      bare
                      label="Card (PDQ)"
                      sub="Swipe on terminal"
                      disabled={false}
                      loading={false}
                      onClick={() => setStep('card_pdq')}
                    />
                    <PayBadge
                      icon={<NotebookPen className="h-4 w-4" />}
                      color="text-orange-600"
                      bg="bg-orange-500/10"
                      label="On Account"
                      sub="Credit sale (AR)"
                      disabled={!isOnline}
                      loading={createIntent.isPending}
                      offlineBadge={!isOnline}
                      onClick={handleOnAccount}
                    />
                    {(customerCreditAvailable ?? 0) > 0 && (
                      <PayBadge
                        icon={<Coins className="h-4 w-4" />}
                        color="text-amber-600"
                        bg="bg-amber-500/10"
                        label="Apply Credit"
                        sub={`${fmt(customerCreditAvailable ?? 0)} available`}
                        disabled={!isOnline}
                        loading={createIntent.isPending}
                        offlineBadge={!isOnline}
                        onClick={handleCustomerCredit}
                      />
                    )}
                    {canRedeemLoyaltyFor(roundedTotal, loyaltyAccount) && (
                      <PayBadge
                        icon={<Sparkles className="h-4 w-4" />}
                        color="text-fuchsia-600"
                        bg="bg-fuchsia-500/10"
                        label="Redeem Points"
                        sub={`${loyaltyAccount!.pointsBalance.toLocaleString()} pts available`}
                        disabled={!isOnline}
                        loading={redeemToOrder.isPending}
                        offlineBadge={!isOnline}
                        onClick={handleRedeemLoyalty}
                      />
                    )}
                    {gateways?.complimentary && (
                      <PayBadge
                        icon={<Gift className="h-4 w-4" />}
                        color="text-pink-600"
                        bg="bg-pink-500/10"
                        label="Complimentary"
                        sub="No charge"
                        disabled={false}
                        loading={createIntent.isPending}
                        onClick={handleComplimentary}
                      />
                    )}
                    {canChargeRoom && (
                      <PayBadge
                        icon={<Building2 className="h-4 w-4" />}
                        color="text-indigo-600"
                        bg="bg-indigo-500/10"
                        label="Room"
                        sub="Charge to room"
                        disabled={!isOnline}
                        loading={false}
                        offlineBadge={!isOnline}
                        onClick={() => setStep('room_select')}
                      />
                    )}
                  </div>
                </div>

                {/* ── Online gateways (treasury-synced) ────────────────── */}
                {isOnline && (gateways?.mpesa || gateways?.paystack || gateways?.wallet || gateways?.payhero) && (
                  <div style={{ order: onlineLeads ? 1 : 2 }}>
                    <p className="text-[10px] font-bold uppercase tracking-widest text-muted-foreground mb-2.5 flex items-center gap-1.5">
                      <Zap className="h-3 w-3 text-primary" />
                      Online payments
                    </p>
                    <div className="flex flex-wrap gap-2.5">
                      {gateways?.mpesa && (
                        <span className="inline-flex" style={{ order: onlineRank('mpesa') }}>
                        <PayBadge
                          icon={<MpesaLogo className="h-4 w-7 rounded" />}
                          color="text-green-600"
                          bg="bg-green-500/10"
                          label="STK Push"
                          sub="Prompt to phone"
                          disabled={false}
                          loading={createIntent.isPending}
                          onClick={() => handleDigital('mpesa')}
                        />
                        </span>
                      )}
                      {gateways?.mpesa_c2b && (
                        <PayBadge
                          icon={<MpesaLogo className="h-4 w-7 rounded" />}
                          color="text-green-700"
                          bg="bg-green-500/10"
                          label="C2B"
                          sub="Customer paid the till"
                          disabled={false}
                          loading={false}
                          onClick={() => setStep('c2b')}
                        />
                      )}
                      {gateways?.paystack && (
                        <span className="inline-flex" style={{ order: onlineRank('paystack') }}>
                        <PayBadge
                          icon={<CreditCard className="h-4 w-4" />}
                          color="text-blue-600"
                          bg="bg-blue-500/10"
                          label="Card / M-Pesa"
                          sub="Paystack — prompts customer"
                          disabled={false}
                          loading={createIntent.isPending}
                          onClick={() => handleDigital('card')}
                        />
                        </span>
                      )}
                      {gateways?.wallet && (
                        <PayBadge
                          icon={<Wallet className="h-4 w-4" />}
                          color="text-purple-600"
                          bg="bg-purple-500/10"
                          label="Wallet"
                          sub="Airtel Money & more"
                          disabled={false}
                          loading={createIntent.isPending}
                          onClick={() => handleDigital('wallet')}
                        />
                      )}
                      {/* PayHero is its own gateway, like Paystack: one badge opening the PayHero
                          modal, where the customer picks M-Pesa, Airtel, card or another rail. */}
                      {gateways?.payhero && (
                        <span className="inline-flex" style={{ order: onlineRank('payhero') }}>
                        <PayBadge
                          icon={<PayHeroLogo className="h-7 w-12" />}
                          bare
                          ariaLabel="PayHero"
                          sub={payheroSublabel(payheroRails(gateways, paymentOptions))}
                          disabled={false}
                          loading={createIntent.isPending}
                          onClick={() => handleDigital('payhero', 'payhero')}
                        />
                        </span>
                      )}
                    </div>
                  </div>
                )}

                {/* ── Ladder fallback: the M-Pesa code, once an online attempt failed or closed ── */}
                {showCodeFallback && (
                  <div style={{ order: 3 }}>
                    <p className="text-[10px] font-bold uppercase tracking-widest text-muted-foreground mb-2.5">
                      If the online payment did not go through
                    </p>
                    <div className="flex flex-wrap gap-2.5">
                      <PayBadge
                        icon={<Hash className="h-4 w-4" />}
                        color="text-yellow-600"
                        bg="bg-yellow-500/10"
                        label="M-Pesa Code"
                        sub="Enter ref code"
                        disabled={false}
                        loading={false}
                        onClick={() => openManualStep('mpesa_manual')}
                      />
                    </div>
                  </div>
                )}

                {!isOnline && (
                  <div style={{ order: 4 }} className="flex items-center gap-2 rounded-xl bg-amber-500/10 border border-amber-400/20 px-4 py-3 text-xs text-amber-700 dark:text-amber-400 font-medium">
                    <WifiOff className="h-4 w-4 shrink-0" />
                    Offline. Cash, card and code payments still work. Online payments come back when you reconnect.
                  </div>
                )}
              </div>
            )}

            {/* ── Cash tendered ─────────────────────────────────────────── */}
            {step === 'cash' && (
              <div className="p-5 space-y-4">
                <label className="block">
                  <span className="text-sm font-medium text-foreground">Cash Tendered ({currency})</span>
                  <input
                    type="number"
                    value={cashTendered}
                    onChange={(e) => setCashTendered(e.target.value)}
                    className="mt-1 w-full bg-background border border-border rounded-xl py-3 px-4 text-2xl font-bold focus:ring-2 focus:ring-primary/40 focus:outline-none tabular-nums"
                    autoFocus
                  />
                </label>
                <div className="grid grid-cols-3 gap-2">
                  {[roundedTotal, Math.ceil(roundedTotal / 100) * 100, Math.ceil(roundedTotal / 500) * 500]
                    .filter((v, i, a) => a.indexOf(v) === i)
                    .map((amt) => (
                      <button
                        key={amt}
                        type="button"
                        onClick={() => setCashTendered(String(amt))}
                        className={cn(
                          'py-2 rounded-xl border text-sm font-semibold transition-all',
                          parseFloat(cashTendered) === amt
                            ? 'border-primary bg-primary/10 text-primary'
                            : 'border-border hover:border-primary/40'
                        )}
                      >
                        {amt.toLocaleString()}
                      </button>
                    ))}
                </div>
                {change >= 0 && (
                  <div className="flex justify-between text-sm rounded-xl bg-green-500/10 px-4 py-3">
                    <span className="text-muted-foreground font-medium">Change</span>
                    <span className="font-bold text-green-600 tabular-nums">{fmt(change)}</span>
                  </div>
                )}
                {!isOnline && (
                  <div className="flex items-center gap-2 rounded-xl bg-amber-500/10 px-4 py-3 text-xs text-amber-700 dark:text-amber-400 font-medium">
                    <WifiOff className="h-4 w-4 shrink-0" />
                    Offline — will sync when connection is restored.
                  </div>
                )}
                <button
                  onClick={handleCashConfirm}
                  disabled={parseFloat(cashTendered) < roundedTotal || createIntent.isPending}
                  className="w-full min-h-12 rounded-xl bg-primary text-primary-foreground font-bold flex items-center justify-center gap-2 disabled:opacity-40 hover:bg-primary/90 transition-colors"
                >
                  {createIntent.isPending
                    ? <Loader2 className="h-5 w-5 animate-spin" />
                    : <CheckCircle2 className="h-5 w-5" />}
                  {isOnline ? 'Confirm Cash' : 'Save & Sync Later'}
                </button>
                <button onClick={() => setStep('select')} className="w-full py-2 text-sm text-muted-foreground hover:text-foreground transition-colors">
                  ← Back
                </button>
              </div>
            )}

            {/* ── M-Pesa reference (offline code entry) ─────────────────── */}
            {step === 'manual' && (() => {
              const copy = MANUAL_CODE_TENDERS[manualMethod];
              const payTo = manualCodePayToLine(manualMethod, posSettings);
              const codeValid = isValidManualCode(manualMethod, manualRef);
              const showFormatHint = manualMethod !== 'mpesa_manual' && manualRef.trim() !== '' && !codeValid;
              return (
              <div className="p-5 space-y-4">
                <p className="text-sm text-muted-foreground">
                  {manualMethod === 'mpesa_manual'
                    ? <>Enter the M-Pesa transaction code from the customer&apos;s SMS (paybill or till number payment).</>
                    : <>Enter the {copy.network} transaction ID from the customer&apos;s SMS.</>}
                </p>
                {payTo && (
                  <p className="rounded-xl bg-muted px-4 py-2.5 text-sm font-semibold text-foreground">{payTo}</p>
                )}
                {!isOnline && (
                  <div className="flex items-center gap-2 rounded-xl bg-amber-500/10 px-4 py-3 text-xs text-amber-700 dark:text-amber-400 font-medium">
                    <WifiOff className="h-4 w-4 shrink-0" />
                    Offline. The code is saved here and sent when you reconnect.
                  </div>
                )}
                <label className="block">
                  <span className="text-sm font-medium text-foreground">{copy.title}</span>
                  <input
                    type="text"
                    placeholder={copy.placeholder}
                    value={manualRef}
                    onChange={(e) => setManualRef(e.target.value.toUpperCase())}
                    onKeyDown={(e) => { if (e.key === 'Enter' && codeValid && !createIntent.isPending) void handleManualConfirm(); }}
                    className="mt-1 w-full bg-background border border-border rounded-xl py-3 px-4 text-xl font-bold tracking-widest uppercase focus:ring-2 focus:ring-primary/40 focus:outline-none"
                    autoFocus
                    maxLength={copy.maxLength}
                  />
                </label>
                {showFormatHint && (
                  <p className="text-xs text-amber-600">Use 6 to 30 letters or digits. Dots and dashes are fine.</p>
                )}
                <button
                  onClick={() => handleManualConfirm()}
                  disabled={!codeValid || createIntent.isPending}
                  className="w-full min-h-12 rounded-xl bg-primary text-primary-foreground font-bold flex items-center justify-center gap-2 disabled:opacity-40 hover:bg-primary/90 transition-colors"
                >
                  {createIntent.isPending
                    ? <Loader2 className="h-5 w-5 animate-spin" />
                    : <CheckCircle2 className="h-5 w-5" />}
                  {isOnline ? `Confirm ${copy.network}` : 'Record & Verify Later'}
                </button>
                <button onClick={() => setStep('select')} className="w-full py-2 text-sm text-muted-foreground hover:text-foreground transition-colors">
                  ← Back
                </button>
              </div>
              );
            })()}

            {/* ── Other (named by the cashier, optional reference) ─────── */}
            {step === 'other' && (
              <div className="p-5 space-y-4">
                <p className="text-sm text-muted-foreground">
                  Say how the customer paid. Add a reference if there is one.
                </p>
                {!isOnline && (
                  <div className="flex items-center gap-2 rounded-xl bg-amber-500/10 px-4 py-3 text-xs text-amber-700 dark:text-amber-400 font-medium">
                    <WifiOff className="h-4 w-4 shrink-0" />
                    Offline. The payment is saved here and sent when you reconnect.
                  </div>
                )}
                <label className="block">
                  <span className="text-sm font-medium text-foreground">How they paid</span>
                  <input
                    type="text"
                    placeholder="e.g. Bank deposit"
                    value={otherLabel}
                    onChange={(e) => setOtherLabel(e.target.value)}
                    className="mt-1 w-full bg-background border border-border rounded-xl py-3 px-4 text-lg font-semibold focus:ring-2 focus:ring-primary/40 focus:outline-none"
                    autoFocus
                    maxLength={PAYMENT_LABEL_MAX}
                  />
                </label>
                <label className="block">
                  <span className="text-sm font-medium text-foreground">Reference (optional)</span>
                  <input
                    type="text"
                    value={manualRef}
                    onChange={(e) => setManualRef(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter' && isValidPaymentLabel(otherLabel) && !createIntent.isPending) void handleOtherConfirm(); }}
                    className="mt-1 w-full bg-background border border-border rounded-xl py-2.5 px-4 text-base focus:ring-2 focus:ring-primary/40 focus:outline-none"
                    maxLength={OTHER_REF_MAX}
                  />
                </label>
                <button
                  onClick={() => handleOtherConfirm()}
                  disabled={!isValidPaymentLabel(otherLabel) || createIntent.isPending}
                  className="w-full min-h-12 rounded-xl bg-primary text-primary-foreground font-bold flex items-center justify-center gap-2 disabled:opacity-40 hover:bg-primary/90 transition-colors"
                >
                  {createIntent.isPending
                    ? <Loader2 className="h-5 w-5 animate-spin" />
                    : <CheckCircle2 className="h-5 w-5" />}
                  {isOnline ? 'Confirm Payment' : 'Save & Sync Later'}
                </button>
                <button onClick={() => setStep('select')} className="w-full py-2 text-sm text-muted-foreground hover:text-foreground transition-colors">
                  ← Back
                </button>
              </div>
            )}

            {/* ── Card / PDQ (external terminal — settles immediately) ──────── */}
            {step === 'card_pdq' && (
              <div className="p-5 space-y-4">
                <p className="text-sm text-muted-foreground">
                  Run the card on your PDQ / card machine, then record the auth code printed on its receipt (optional).
                </p>
                <label className="block">
                  <span className="text-sm font-medium text-foreground">Auth Code (from receipt)</span>
                  <input
                    type="text"
                    placeholder="Optional"
                    value={cardRef}
                    onChange={(e) => setCardRef(e.target.value.toUpperCase())}
                    className="mt-1 w-full bg-background border border-border rounded-xl py-3 px-4 text-lg font-bold tracking-wide uppercase focus:ring-2 focus:ring-blue-500/40 focus:outline-none"
                    autoFocus
                    maxLength={32}
                  />
                </label>
                <button
                  onClick={handleCardManualConfirm}
                  disabled={createIntent.isPending}
                  className="w-full min-h-12 rounded-xl bg-blue-600 text-white font-bold flex items-center justify-center gap-2 disabled:opacity-40 hover:bg-blue-700 transition-colors"
                >
                  {createIntent.isPending ? <Loader2 className="h-5 w-5 animate-spin" /> : <CheckCircle2 className="h-5 w-5" />}
                  Confirm Card Payment
                </button>
                <button onClick={() => setStep('select')} className="w-full py-2 text-sm text-muted-foreground hover:text-foreground transition-colors">
                  ← Back
                </button>
              </div>
            )}

            {/* ── M-Pesa C2B (customer paid the till directly) ────────────── */}
            {step === 'c2b' && (
              <C2BPaymentMatcher
                amount={roundedTotal}
                currency={currency}
                orderId={orderId}
                tenderId={tenderId}
                isOnline={isOnline}
                onCancel={() => setStep('select')}
                onClaimed={handleC2BClaimed}
                showSimulateButton={isDemo}
              />
            )}

            {/* ── Room select ───────────────────────────────────────────── */}
            {step === 'room_select' && (
              <div className="p-5 space-y-3">
                <p className="text-sm text-muted-foreground">Select the occupied room to post this bill to:</p>
                <input
                  type="text"
                  placeholder="Search room or guest name…"
                  value={roomSearch}
                  onChange={(e) => setRoomSearch(e.target.value)}
                  className="w-full bg-accent/30 border-none rounded-xl py-2 px-4 text-sm focus:ring-1 focus:ring-primary transition-all"
                  autoFocus
                />
                {roomsLoading ? (
                  <div className="flex justify-center py-8">
                    <Loader2 className="h-5 w-5 animate-spin text-primary" />
                  </div>
                ) : filteredRooms.length === 0 ? (
                  <p className="text-center py-8 text-sm text-muted-foreground">No occupied rooms found.</p>
                ) : (
                  <div className="space-y-2 max-h-64 overflow-y-auto">
                    {filteredRooms.map((room) => {
                      const guest = room.edges?.guests?.[0];
                      return (
                        <button
                          key={room.id}
                          onClick={() => { setSelectedRoom(room); setStep('room_confirm'); }}
                          className="w-full flex items-center gap-3 px-4 py-3 rounded-xl border-2 border-border hover:border-indigo-500/50 hover:bg-indigo-500/5 transition-all text-left"
                        >
                          <div className="h-10 w-10 rounded-lg bg-indigo-500/10 flex items-center justify-center shrink-0">
                            <Building2 className="h-5 w-5 text-indigo-600" />
                          </div>
                          <div className="flex-1 min-w-0">
                            <p className="font-bold text-sm">Room {room.room_number}</p>
                            <p className="text-xs text-muted-foreground truncate">
                              {guest?.guest_name ?? room.room_type}
                            </p>
                          </div>
                          <span className="text-xs bg-emerald-500/10 text-emerald-600 font-semibold px-2 py-0.5 rounded-full">
                            Occupied
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
                <button onClick={() => setStep('select')} className="w-full py-2 text-sm text-muted-foreground hover:text-foreground transition-colors">
                  ← Back
                </button>
              </div>
            )}

            {/* ── Room charge confirm ───────────────────────────────────── */}
            {step === 'room_confirm' && selectedRoom && (
              <div className="p-5 space-y-4">
                <div className="bg-indigo-500/5 border border-indigo-500/20 rounded-xl p-4 space-y-3">
                  <div className="flex items-center gap-3">
                    <div className="h-10 w-10 rounded-lg bg-indigo-500/10 flex items-center justify-center">
                      <Building2 className="h-5 w-5 text-indigo-600" />
                    </div>
                    <div>
                      <p className="font-bold text-sm">Room {selectedRoom.room_number}</p>
                      <p className="text-xs text-muted-foreground">
                        {selectedRoom.edges?.guests?.[0]?.guest_name ?? selectedRoom.room_type}
                      </p>
                    </div>
                  </div>
                  <div className="border-t border-indigo-500/10 pt-3 space-y-1.5">
                    <div className="flex justify-between text-sm">
                      <span className="text-muted-foreground">Order</span>
                      <span className="font-medium">{orderNumber}</span>
                    </div>
                    <div className="flex justify-between text-sm">
                      <span className="text-muted-foreground">Amount</span>
                      <span className="font-bold text-base">{fmt(roundedTotal)}</span>
                    </div>
                    <div className="flex justify-between text-sm">
                      <span className="text-muted-foreground">Charge type</span>
                      <span className="font-medium">Restaurant</span>
                    </div>
                  </div>
                </div>
                <p className="text-xs text-muted-foreground text-center">
                  This charge will be added to the room folio and settled at checkout.
                </p>
                <button
                  onClick={handleRoomCharge}
                  disabled={createIntent.isPending}
                  className="w-full min-h-12 rounded-xl bg-indigo-600 text-white font-bold flex items-center justify-center gap-2 disabled:opacity-40 hover:bg-indigo-700 transition-colors"
                >
                  {createIntent.isPending
                    ? <Loader2 className="h-5 w-5 animate-spin" />
                    : <Building2 className="h-5 w-5" />}
                  Post to Room {selectedRoom.room_number}
                </button>
                <button onClick={() => setStep('room_select')} className="w-full py-2 text-sm text-muted-foreground hover:text-foreground transition-colors">
                  ← Choose different room
                </button>
              </div>
            )}

            {/* ── Confirmed ─────────────────────────────────────────────── */}
            {step === 'confirmed' && (
              <div className="flex flex-col items-center justify-center py-12 px-6 text-center">
                <div className="h-20 w-20 rounded-full bg-green-500/10 flex items-center justify-center mb-4">
                  <CheckCircle2 className="h-10 w-10 text-green-500" />
                </div>
                <h3 className="text-xl font-bold mb-1">Payment Successful</h3>
                <p className="text-sm text-muted-foreground">Order {orderNumber} has been settled.</p>
                <p className="text-2xl font-bold text-foreground mt-2 tabular-nums">
                  {fmt(roundedTotal)}
                </p>
                <button
                  onClick={onClose}
                  className="mt-6 px-8 py-2.5 rounded-xl bg-primary text-primary-foreground font-bold hover:bg-primary/90 transition-colors"
                >
                  Done
                </button>
              </div>
            )}

            {/* ── Offline queued ────────────────────────────────────────── */}
            {step === 'offline_queued' && (
              <div className="flex flex-col items-center justify-center py-12 px-6 text-center">
                <div className="h-20 w-20 rounded-full bg-amber-500/10 flex items-center justify-center mb-4">
                  <Clock className="h-10 w-10 text-amber-500" />
                </div>
                <h3 className="text-xl font-bold mb-1">Payment Queued</h3>
                <p className="text-sm text-muted-foreground">
                  You are offline. Payment for {orderNumber} saved locally — syncs automatically when reconnected.
                </p>
                <button
                  onClick={onClose}
                  className="mt-6 px-8 py-2.5 rounded-xl bg-primary text-primary-foreground font-bold hover:bg-primary/90 transition-colors"
                >
                  Done
                </button>
              </div>
            )}

            {/* ── Failed ────────────────────────────────────────────────── */}
            {step === 'failed' && (
              <div className="flex flex-col items-center justify-center py-12 px-6 text-center">
                <div className="h-20 w-20 rounded-full bg-destructive/10 flex items-center justify-center mb-4">
                  <XCircle className="h-10 w-10 text-destructive" />
                </div>
                <h3 className="text-xl font-bold mb-1">Payment Failed</h3>
                <p className="text-sm text-muted-foreground">
                  {errorMsg || 'Something went wrong. Please try again or choose a different method.'}
                </p>
                <button
                  onClick={() => setStep('select')}
                  className="mt-6 px-8 py-2.5 rounded-xl border border-border font-bold hover:bg-accent transition-colors"
                >
                  Try Again
                </button>
                {showCodeFallback && (
                  <button
                    onClick={() => openManualStep('mpesa_manual')}
                    className="mt-3 px-8 py-2.5 rounded-xl bg-yellow-500/10 text-yellow-700 font-bold hover:bg-yellow-500/20 transition-colors"
                  >
                    Enter the M-Pesa code instead
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Credit-sale terms capture (due date default +30d, notes) — shared component. */}
      <CreditSaleDetailsModal
        open={creditDetailsOpen}
        amountLabel={fmt(roundedTotal)}
        amount={roundedTotal}
        availableStoreCredit={customerCreditAvailable ?? 0}
        loading={createIntent.isPending}
        onCancel={() => setCreditDetailsOpen(false)}
        onConfirm={handleOnAccountConfirm}
      />

      {/* Complimentary (no-charge): reason first... */}
      <ComplimentarySaleModal
        open={complimentaryReasonOpen}
        orderNumber={orderNumber}
        amountLabel={fmt(roundedTotal)}
        onClose={() => setComplimentaryReasonOpen(false)}
        onConfirm={handleComplimentaryReasonConfirm}
      />
      {/* ...then MANDATORY manager approval (scan card / PIN / one-time code) — always shown, no
          self-approve shortcut, since this books a real, unrecovered inventory cost. */}
      <ApprovalDialog
        open={complimentaryApprovalOpen}
        action="order.complimentary"
        description={`A manager must approve closing bill #${orderNumber} as complimentary.`}
        confirmLabel="Authorize complimentary"
        onApproved={handleComplimentaryApproved}
        onClose={() => setComplimentaryApprovalOpen(false)}
      />
    </>
  );
}

// Compact badge-style payment option: a rounded pill with a small toned icon chip + label/sub
// inline. Replaces the old large card tiles so the method list reads as one organised row of
// badges rather than a grid of bulky cards.
function PayBadge({
  icon, color = '', bg = '', label, ariaLabel, bare = false, sub, disabled, loading, offlineBadge, onClick,
}: {
  icon: React.ReactNode;
  color?: string;
  bg?: string;
  /** Omit when the logo already says the name (PayHero, M-Pesa); pass ariaLabel instead. */
  label?: string;
  ariaLabel?: string;
  /** The icon brings its own colour and shape (shared-ui-lib marks and logos): no tinted disc. */
  bare?: boolean;
  sub: string;
  disabled: boolean;
  loading: boolean;
  offlineBadge?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled || loading}
      title={offlineBadge ? 'Requires internet' : sub}
      aria-label={label ? undefined : ariaLabel}
      className={cn(
        'group inline-flex items-center gap-2.5 rounded-full border pl-2 pr-4 py-1.5 transition-all active:scale-95',
        disabled || loading
          ? 'border-border opacity-40 cursor-not-allowed'
          : 'border-border hover:border-primary/50 hover:bg-accent/40'
      )}
    >
      <span className={cn('h-8 flex items-center justify-center shrink-0', bare ? 'min-w-8' : 'w-8 rounded-full', !bare && bg, color)}>
        {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : icon}
      </span>
      <span className="text-left leading-tight">
        {label && <span className="block text-sm font-bold">{label}</span>}
        <span className="block text-[10px] text-muted-foreground">
          {offlineBadge ? 'Requires internet' : sub}
        </span>
      </span>
    </button>
  );
}
