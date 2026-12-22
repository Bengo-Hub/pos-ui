import { apiClient } from '@/lib/api/client';
import type { CloseKind, VarianceReason } from '@/lib/api/cash-control-shape';

export * from '@/lib/api/cash-control-shape';

export const cashControlApi = {
  /** The tenant's active variance reason codes for a close (empty when treasury has none). */
  varianceReasons: (tenantId: string, appliesTo: CloseKind) =>
    apiClient
      .get<{ reasons: VarianceReason[] }>(`/api/v1/${tenantId}/pos/cash-control/variance-reasons`, { applies_to: appliesTo })
      .then((r) => r.reasons ?? []),
};
