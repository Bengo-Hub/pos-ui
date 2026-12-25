import { normaliseRecapResult } from '@bengo-hub/shared-ui-lib/recap';
import { apiClient } from './client';

export type RecapScope = 'business' | 'outlet';

function base(tenantId: string) {
  return `/api/v1/${tenantId}/pos/recap`;
}

export const recapApi = {
  /** The business or one outlet's year. */
  get: (tenantId: string, year: number, scope: RecapScope = 'business', outletId?: string) =>
    apiClient
      .get<unknown>(base(tenantId), { year, scope, outlet_id: scope === 'outlet' ? outletId : undefined }, { suppressErrorToast: true })
      .then(normaliseRecapResult),

  /** The signed-in staff member's own year. */
  mine: (tenantId: string, year: number) =>
    apiClient.get<unknown>(`${base(tenantId)}/me`, { year }, { suppressErrorToast: true }).then(normaliseRecapResult),

  /** The year the dashboard banner promotes now, or null outside the season. */
  launcher: (tenantId: string) =>
    apiClient.get<unknown>(`${base(tenantId)}/launcher`, undefined, { suppressErrorToast: true }).then(normaliseRecapResult),

  /** Asks pos-api to compute a recap again; it queues the work (202) or answers 429 inside the cooldown. */
  refresh: (tenantId: string, body: { year: number; scope: RecapScope | 'staff'; outlet_id?: string }) =>
    apiClient.post<unknown>(`${base(tenantId)}/refresh`, body, { suppressErrorToast: true }),
};
