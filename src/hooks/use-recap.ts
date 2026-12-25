'use client';

import { useMutation, useQuery, useQueryClient, type Query } from '@tanstack/react-query';
import { useTenantId } from '@/hooks/useTenantId';
import { isRecapComputing, recapPollDelay, type RecapResult } from '@bengo-hub/shared-ui-lib/recap';
import { recapApi, type RecapScope } from '@/lib/api/recap';

/** While pos-api computes (202), poll with the shared bounded backoff, then stop. */
function pollWhileComputing(query: Query<RecapResult, Error, RecapResult, readonly unknown[]>): number | false {
  return isRecapComputing(query.state.data) ? recapPollDelay(query.state.dataUpdateCount - 1) : false;
}

const STALE_MS = 10 * 60 * 1000;

export function useRecap(year: number, scope: RecapScope = 'business', outletId?: string, enabled = true) {
  const tenantId = useTenantId() ?? '';
  return useQuery({
    queryKey: ['pos-recap', tenantId, year, scope, scope === 'outlet' ? outletId ?? '' : ''],
    queryFn: () => recapApi.get(tenantId, year, scope, outletId),
    enabled: enabled && !!tenantId && year > 2000 && (scope !== 'outlet' || !!outletId),
    staleTime: STALE_MS,
    retry: 1,
    refetchInterval: pollWhileComputing,
  });
}

export function useMyRecap(year: number, enabled = true) {
  const tenantId = useTenantId() ?? '';
  return useQuery({
    queryKey: ['pos-recap-me', tenantId, year],
    queryFn: () => recapApi.mine(tenantId, year),
    enabled: enabled && !!tenantId && year > 2000,
    staleTime: STALE_MS,
    retry: 1,
    refetchInterval: pollWhileComputing,
  });
}

/** The banner's recap; quiet on errors (a plan without the feature simply shows no banner). */
export function useRecapLauncher() {
  const tenantId = useTenantId() ?? '';
  return useQuery({
    queryKey: ['pos-recap-launcher', tenantId],
    queryFn: () => recapApi.launcher(tenantId).catch(() => null),
    enabled: !!tenantId,
    staleTime: 60 * 60 * 1000,
    retry: false,
    refetchOnWindowFocus: false,
    refetchInterval: pollWhileComputing,
  });
}

export function useRefreshRecap() {
  const tenantId = useTenantId() ?? '';
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { year: number; scope: RecapScope | 'staff'; outlet_id?: string }) => recapApi.refresh(tenantId, body),
    onSuccess: (_data, body) => {
      const key = body.scope === 'staff' ? ['pos-recap-me', tenantId, body.year] : ['pos-recap', tenantId, body.year];
      // The service queued a recompute; show "computing" and let the bounded poll pick it up.
      qc.setQueriesData({ queryKey: key }, { status: 'computing' } as RecapResult);
      qc.invalidateQueries({ queryKey: key });
    },
  });
}
