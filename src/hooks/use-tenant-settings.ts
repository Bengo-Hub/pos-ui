'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { tenantSettingsApi, type TenantSettingView } from '@/lib/api/approvals';
import { useTenantId } from '@/hooks/useTenantId';

/** Setting keys with platform defaults that a tenant can customise (pos-api tenantconfig). */
export const TENANT_SETTING_KEYS = {
  cashierLimits: 'pos.cashier_limits',
  approvalLadder: 'pos.approval_ladder',
  c2bAccountReference: 'pos.c2b_account_reference',
  offSystemReceipts: 'pos.off_system_receipts',
} as const;

/** One tenant setting: the effective value, whether the tenant customised it, and the default. */
export function useTenantSetting<T>(key: string) {
  const tenantId = useTenantId() ?? '';
  return useQuery({
    queryKey: ['tenant-setting', tenantId, key],
    queryFn: () => tenantSettingsApi.get<T>(tenantId, key),
    enabled: !!tenantId,
    staleTime: 60_000,
  });
}

/** Save (customise) or reset (back to the platform default) one tenant setting. */
export function useTenantSettingMutations<T>(key: string) {
  const tenantId = useTenantId() ?? '';
  const qc = useQueryClient();
  const done = (v: TenantSettingView<T> | TenantSettingView) => {
    qc.setQueryData(['tenant-setting', tenantId, key], v);
  };
  return {
    save: useMutation({ mutationFn: (value: T) => tenantSettingsApi.save<T>(tenantId, key, value), onSuccess: done }),
    reset: useMutation({ mutationFn: () => tenantSettingsApi.reset(tenantId, key), onSuccess: done }),
  };
}
