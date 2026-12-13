import { apiClient } from '@/lib/api/client';

/** Off-system receipt sheets (C11): sales written in a receipt book while the till was down. */
export interface OffSystemItem { sku?: string; name: string; quantity: number; unit_price: number }

export interface OffSystemLine {
  id: string;
  receipt_number: string;
  customer_name?: string;
  customer_phone?: string;
  amount: number;
  payment_method: string;
  payment_reference?: string;
  items?: OffSystemItem[];
  flags?: string[];
  posted_order_number?: string;
  posted_order_id?: string;
}

export interface OffSystemReconciliation {
  sheet_total: number;
  lines_total: number;
  bank_total?: number;
  sheet_vs_lines: number;
  lines_vs_bank?: number;
  balanced: boolean;
  blocking_flags: number;
  warning_flags: number;
  ready_to_approve: boolean;
}

export type OffSystemStatus = 'draft' | 'submitted' | 'returned' | 'approved' | 'rejected';

export interface OffSystemSheet {
  id: string;
  outlet_id: string;
  business_date: string;
  book_number: string;
  series_start?: number | null;
  series_end?: number | null;
  sheet_total: number;
  bank_total?: number | null;
  currency: string;
  status: OffSystemStatus;
  version: number;
  photos: Array<{ version: number; url?: string; uploaded_at?: string }>;
  note?: string;
  reject_reason?: string;
  photos_deleted_at?: string | null;
  created_at: string;
  lines?: OffSystemLine[];
  reconciliation?: OffSystemReconciliation;
}

export interface OffSystemLineInput {
  receipt_number?: string;
  customer_name?: string;
  customer_phone?: string;
  amount?: number;
  payment_method?: string;
  payment_reference?: string;
  items?: OffSystemItem[];
  /** Why an approver changed the line (Fix); kept in the audit log with before and after. */
  reason?: string;
}

export interface CreateOffSystemSheetInput {
  outlet_id?: string;
  business_date: string;
  book_number: string;
  series_start?: number;
  series_end?: number;
  sheet_total: number;
  bank_total?: number;
  currency?: string;
  note?: string;
  lines?: OffSystemLineInput[];
  submit?: boolean;
}

const base = (tid: string) => `/api/v1/${tid}/pos/off-system-sheets`;

export const offSystemApi = {
  list: (tid: string, status?: string) =>
    apiClient.get<{ data: OffSystemSheet[] }>(base(tid), status ? { status } : {}).then((r) => r.data ?? []),
  get: (tid: string, id: string) => apiClient.get<OffSystemSheet>(`${base(tid)}/${id}`),
  create: (tid: string, input: CreateOffSystemSheetInput) => apiClient.post<OffSystemSheet>(base(tid), input),
  update: (tid: string, id: string, input: Partial<CreateOffSystemSheetInput> & { reason?: string }) =>
    apiClient.patch<OffSystemSheet>(`${base(tid)}/${id}`, input),
  uploadPhoto: (tid: string, id: string, file: File) => {
    const fd = new FormData();
    fd.append('file', file);
    return apiClient.post<OffSystemSheet>(`${base(tid)}/${id}/photos`, fd, { headers: { 'Content-Type': 'multipart/form-data' } });
  },
  addLine: (tid: string, id: string, line: OffSystemLineInput) => apiClient.post<OffSystemSheet>(`${base(tid)}/${id}/lines`, line),
  fixLine: (tid: string, id: string, lineId: string, line: OffSystemLineInput) =>
    apiClient.patch<OffSystemSheet>(`${base(tid)}/${id}/lines/${lineId}`, line),
  deleteLine: (tid: string, id: string, lineId: string, reason: string) =>
    apiClient.delete<OffSystemSheet>(`${base(tid)}/${id}/lines/${lineId}?reason=${encodeURIComponent(reason)}`),
  reconcile: (tid: string, id: string) =>
    apiClient.get<{ reconciliation: OffSystemReconciliation; flags: Record<string, string[]> }>(`${base(tid)}/${id}/reconcile`),
  submit: (tid: string, id: string) => apiClient.post<OffSystemSheet>(`${base(tid)}/${id}/submit`, {}),
  requestVersion: (tid: string, id: string, reason: string) =>
    apiClient.post<OffSystemSheet>(`${base(tid)}/${id}/request-version`, { reason }),
  reject: (tid: string, id: string, reason: string) => apiClient.post<OffSystemSheet>(`${base(tid)}/${id}/reject`, { reason }),
  approve: (tid: string, id: string) => apiClient.post<OffSystemSheet>(`${base(tid)}/${id}/approve`, {}),
};

/** Plain-language meaning of each line flag pos-api raises (internal/modules/offsystem/checks.go). */
export const OFF_SYSTEM_FLAG_LABELS: Record<string, string> = {
  duplicate: 'Already posted (same number, amount and customer)',
  repeated_in_sheet: 'Repeated on this sheet',
  out_of_series: 'Outside the book number series',
  amount_mismatch: 'Items do not add up to the amount',
  no_items: 'No items listed',
  bad_amount: 'Amount must be above zero',
};
