'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTenantId } from '@/hooks/useTenantId';
import { shiftsApi, type SessionSummary, type ShiftClosePayload, type ShiftHistoryParams, type ShiftOpenPayload } from '@/lib/api/shifts';
import { getSnapshot, cacheSnapshot } from '@/lib/db/pos-db';
import { isEffectivelyOnline, isNetworkShapedError } from '@/lib/connectivity';

function useTenantID() {
  return useTenantId() ?? '';
}

export function useCurrentShift() {
  const tenantId = useTenantID();
  return useQuery({
    queryKey: ['shift-current', tenantId],
    // Offline (incl. cold-start and weak-wifi "effectively offline"): serve the last-known
    // shift snapshot so the gate resolves to the cashier's open shift instead of blocking;
    // cache it through on every online read. Network-shaped failures also fall back.
    queryFn: async () => {
      if (!isEffectivelyOnline()) {
        const snap = await getSnapshot(`shift:${tenantId}`);
        if (snap !== undefined) return snap;
      }
      try {
        const res = await shiftsApi.getCurrent(tenantId);
        await cacheSnapshot(`shift:${tenantId}`, tenantId, res).catch(() => {});
        return res;
      } catch (err) {
        if (isNetworkShapedError(err)) {
          const snap = await getSnapshot(`shift:${tenantId}`);
          if (snap !== undefined) return snap;
        }
        throw err;
      }
    },
    enabled: !!tenantId,
    staleTime: 30_000,
    networkMode: 'always',
    retry: (count, err: any) => err?.response?.status !== 404 && count < 2,
  });
}

export function useSessionSummary(enabled: boolean) {
  const tenantId = useTenantID();
  return useQuery<SessionSummary | null>({
    queryKey: ['shift-summary', tenantId],
    queryFn: () => shiftsApi.getSummary(tenantId),
    enabled: !!tenantId && enabled,
    staleTime: 30_000,
    refetchInterval: 30_000,
    retry: (count, err: any) => err?.response?.status !== 404 && count < 2,
  });
}

export function useShiftHistory(params?: ShiftHistoryParams) {
  const tenantId = useTenantID();
  return useQuery({
    queryKey: ['shift-history', tenantId, params],
    queryFn: () => shiftsApi.getHistory(tenantId, params),
    enabled: !!tenantId,
    staleTime: 60_000,
    placeholderData: (prev) => prev, // keep the current page visible while the next loads
  });
}

/** Opens a shift as asked. Screens start one through useStartShift, which also looks at the clock-in. */
export function useOpenShift() {
  const tenantId = useTenantID();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: ShiftOpenPayload) => shiftsApi.open(tenantId, payload),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['shift-current', tenantId] });
      qc.invalidateQueries({ queryKey: ['shift-summary', tenantId] });
      qc.invalidateQueries({ queryKey: ['pos-session-summary', tenantId] });
    },
  });
}

export function useCloseShift() {
  const tenantId = useTenantID();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: ShiftClosePayload) =>
      shiftsApi.close(tenantId, payload),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['shift-current', tenantId] });
      qc.invalidateQueries({ queryKey: ['shift-summary', tenantId] });
      qc.invalidateQueries({ queryKey: ['shift-history', tenantId] });
      qc.invalidateQueries({ queryKey: ['pos-session-summary', tenantId] });
    },
  });
}
