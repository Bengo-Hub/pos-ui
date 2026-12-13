import { apiClient } from '@/lib/api/client';

/** An approval request routed through the tenant's approval ladder (C32), kept in pos-api. */
export interface ApprovalRequestView {
  id: string;
  action: string;
  amount: number;
  currency?: string;
  outlet_id?: string;
  device_id?: string;
  reason?: string;
  entity_type?: string;
  entity_id?: string;
  context?: Record<string, unknown>;
  requested_by: string;
  requested_by_name?: string;
  levels: string[];
  level_labels: string[];
  current_level: number;
  current_level_label?: string;
  approvals_per_level: number;
  approvals?: Array<{ level?: string; user_id?: string; name?: string; method?: string; at?: string }>;
  status: 'pending' | 'approved' | 'declined' | 'cancelled' | 'expired' | 'consumed';
  critical: boolean;
  decline_reason?: string;
  expires_at?: string;
  created_at: string;
  can_decide: boolean;
}

export interface CreateApprovalRequestInput {
  action: string;
  amount: number;
  currency?: string;
  outlet_id?: string;
  device_id?: string;
  reason?: string;
  entity_type?: string;
  entity_id?: string;
  context?: Record<string, unknown>;
}

export interface DecideApprovalInput {
  /** session: the signed-in approver; pin/card: a step-up token; code: a one-time code. */
  method: 'session' | 'pin' | 'card' | 'code';
  approval_token?: string;
  approval_code?: string;
  outlet_id?: string;
  reason?: string;
}

const base = (tid: string) => `/api/v1/${tid}/pos/approval-requests`;

export const approvalsApi = {
  create: (tid: string, input: CreateApprovalRequestInput) => apiClient.post<ApprovalRequestView>(base(tid), input),
  get: (tid: string, id: string) => apiClient.get<ApprovalRequestView>(`${base(tid)}/${id}`),
  /** The inbox: requests the caller can decide now (default), or their own with mine. */
  list: (tid: string, opts: { status?: string; mine?: boolean } = {}) =>
    apiClient
      .get<{ data: ApprovalRequestView[] }>(base(tid), {
        ...(opts.status ? { status: opts.status } : {}),
        ...(opts.mine ? { mine: '1' } : {}),
      })
      .then((r) => r.data ?? []),
  approve: (tid: string, id: string, input: DecideApprovalInput) =>
    apiClient.post<ApprovalRequestView>(`${base(tid)}/${id}/approve`, input),
  decline: (tid: string, id: string, reason: string) =>
    apiClient.post<ApprovalRequestView>(`${base(tid)}/${id}/decline`, { method: 'session', reason }),
  cancel: (tid: string, id: string) => apiClient.post<ApprovalRequestView>(`${base(tid)}/${id}/cancel`, {}),
};

/** Tenant settings with platform defaults (service_config pattern): a tenant row exists only once
 *  customised; reset deletes it so the platform default applies again. */
export interface TenantSettingView<T = unknown> {
  key: string;
  value: T;
  customised: boolean;
  default: T;
}

const settingsBase = (tid: string) => `/api/v1/${tid}/pos/tenant-settings`;

export const tenantSettingsApi = {
  list: (tid: string) => apiClient.get<{ data: TenantSettingView[] } | TenantSettingView[]>(settingsBase(tid))
    .then((r) => (Array.isArray(r) ? r : r.data ?? [])),
  get: <T,>(tid: string, key: string) => apiClient.get<TenantSettingView<T>>(`${settingsBase(tid)}/${key}`),
  /** The body is the setting's JSON value itself. */
  save: <T,>(tid: string, key: string, value: T) => apiClient.put<TenantSettingView<T>>(`${settingsBase(tid)}/${key}`, value),
  reset: (tid: string, key: string) => apiClient.delete<TenantSettingView>(`${settingsBase(tid)}/${key}`),
};
