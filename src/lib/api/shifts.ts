import { apiClient } from './client';
import type { ClockCheck, ShiftLocation } from '@/lib/shift-clock';
import type { DepositInstruction } from './cash-control-shape';

export interface ShiftSession {
  id: string;
  device_id: string;
  user_id: string;
  opened_at: string;
  closed_at?: string;
  session_status: 'open' | 'closed';
  float_amount: number;
  closing_float?: number;
  variance?: number;
  notes?: string;
}

export interface TenderBreakdown {
  name: string;
  type: string;
  amount: number;
  count: number;
}

export interface SessionSummary {
  session_id: string;
  opened_at: string;
  opening_float: number;
  order_count: number;
  total_revenue: number;
  expected_cash: number;
  refund_count: number;
  total_refunds: number;
  void_count: number;
  tender_breakdown: TenderBreakdown[];
}

export interface ShiftHistoryRow {
  id: string;
  status: string;
  opened_at: string;
  closed_at?: string;
  opening_float: number;
  closing_float?: number;
  variance?: number;
  notes?: string;
  auto_closed?: boolean;
  order_count: number;
  total_revenue: number;
}

/** Filters/pagination for the shift-history endpoint. All optional. */
export interface ShiftHistoryParams {
  from?: string;    // YYYY-MM-DD (interpreted in the tenant timezone) on opened_at
  to?: string;
  status?: 'open' | 'closed';
  page?: number;
  limit?: number;
}

function shiftsBase(tenantId: string) {
  return `/api/v1/${tenantId}/pos/devices/current/sessions`;
}

export const shiftsApi = {
  getCurrent: (tenantId: string) =>
    apiClient.get<ShiftSession>(`${shiftsBase(tenantId)}/current`),

  getSummary: (tenantId: string) =>
    apiClient.get<SessionSummary>(`${shiftsBase(tenantId)}/current/summary`),

  getHistory: (tenantId: string, params?: ShiftHistoryParams) =>
    apiClient.get<{ data: ShiftHistoryRow[]; total: number; page?: number; limit?: number; hasMore?: boolean }>(
      `${shiftsBase(tenantId)}/history`,
      {
        from: params?.from,
        to: params?.to,
        status: params?.status,
        page: params?.page ?? 1,
        limit: params?.limit ?? 20,
      },
    ),

  open: (tenantId: string, payload: ShiftOpenPayload) =>
    apiClient.post<ShiftSession>(`${shiftsBase(tenantId)}/open`, payload),

  /** Whether a shift started or ended here clocks the caller in or out (companies with ERP). */
  clockCheck: (tenantId: string, location?: ShiftLocation) =>
    apiClient.post<ClockCheck>(`/api/v1/${tenantId}/pos/devices/current/clock-check`, { location }, { suppressErrorToast: true, timeout: 8_000 }),

  close: (tenantId: string, payload: ShiftClosePayload) =>
    apiClient.post<ShiftCloseResult>(`${shiftsBase(tenantId)}/close`, payload),
};

/** A shift start: the opening float and, when the ERP needs it, where the browser is. */
export interface ShiftOpenPayload {
  opening_float: number;
  location?: ShiftLocation;
}

/** A shift close: the counted cash, a note and, when chosen, treasury's variance reason code. */
export interface ShiftClosePayload {
  closing_float: number;
  location?: ShiftLocation;
  notes?: string;
  metadata?: { variance_reason_code?: string };
}

/** The close answer; deposit_instruction is present only when treasury gave one (C10). */
export interface ShiftCloseResult {
  session: ShiftSession;
  expected_cash: number;
  variance: number;
  deposit_instruction?: DepositInstruction | null;
}
