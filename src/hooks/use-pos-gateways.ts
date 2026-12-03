'use client';

import { apiClient } from '@/lib/api/client';
import { useTenantId } from '@/hooks/useTenantId';
import { useQuery } from '@tanstack/react-query';
import type { PaymentOptions } from '@/lib/pos/terminal-actions';

export interface POSGateways {
  /** Daraja M-Pesa (the tenant's own paybill or till): STK Push and C2B. */
  mpesa: boolean;
  paystack: boolean;
  wallet: boolean;
  cod: boolean;
  complimentary: boolean;
  /** PayHero, its own gateway like Paystack: one tender opening the PayHero modal. */
  payhero: boolean;
  /** PayHero's rails in the outlet's currency (mpesa, airtel_money, payhero_card, ...). */
  payhero_methods?: string[];
  /** Daraja backs M-Pesa, so C2B till matching works. */
  mpesa_c2b: boolean;
}

// Fail closed until treasury answers: every gateway tender is off. This used to start with M-Pesa
// and Paystack on, so a tenant who never enabled them saw STK Push, C2B and Paystack flash on
// the till (and stay on whenever treasury was unreachable). Cash, Card (PDQ) and Credit Sale are
// not gateway-backed and always show.
const NONE_ENABLED: POSGateways = {
  mpesa: false, paystack: false, wallet: false, cod: false, complimentary: false,
  payhero: false, payhero_methods: [], mpesa_c2b: false,
};

/** The tenant's online payment rails. currency (the outlet's) decides which PayHero rails exist
 *  (e.g. MTN and Airtel for UGX). */
export function usePOSGateways(currency?: string) {
  const tenantID = useTenantId() ?? '';
  const cur = (currency ?? '').toUpperCase();
  return useQuery({
    queryKey: ['pos-gateways', tenantID, cur],
    queryFn: () => apiClient.get<POSGateways>(`/api/v1/${tenantID}/pos/gateways${cur ? `?currency=${cur}` : ''}`),
    enabled: !!tenantID,
    staleTime: 5 * 60_000,
    placeholderData: NONE_ENABLED,
  });
}

// Until pos-api answers, the ladder is unknown and the till keeps its default order (the M-Pesa
// code stays with the always-on tenders), so a slow call never hides a way to pay.
const LADDER_UNKNOWN: PaymentOptions = { primary: [], ladder: [], standalone: [], source: 'unknown' };

/** The tenant's payment ladder for the till (treasury payment-options, context pos), through
 *  pos-api, which serves its last good answer while treasury is unreachable. */
export function usePOSPaymentOptions(currency?: string) {
  const tenantID = useTenantId() ?? '';
  const cur = (currency ?? '').toUpperCase();
  return useQuery({
    queryKey: ['pos-payment-options', tenantID, cur],
    queryFn: () => apiClient.get<PaymentOptions>(`/api/v1/${tenantID}/pos/payment-options${cur ? `?currency=${cur}` : ''}`),
    enabled: !!tenantID,
    staleTime: 5 * 60_000,
    placeholderData: LADDER_UNKNOWN,
  });
}
