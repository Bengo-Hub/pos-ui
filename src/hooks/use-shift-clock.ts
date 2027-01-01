'use client';

import { useMutation, useQuery } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useSubscription } from '@/hooks/use-subscription';
import { useOpenShift } from '@/hooks/useShifts';
import { useTenantId } from '@/hooks/useTenantId';
import { shiftsApi } from '@/lib/api/shifts';
import { isEffectivelyOnline } from '@/lib/connectivity';
import { endingNote, findShiftPlace, NOT_FOLLOWED, startedNote, type ShiftPlace } from '@/lib/shift-clock';

/** Asks whether a shift here clocks the caller in or out. Never fails: a shift must go on without it. */
function useFindShiftPlace(): () => Promise<ShiftPlace> {
  const tenantId = useTenantId() ?? '';
  const { activeServiceTags } = useSubscription();
  // Undefined means not loaded yet or not limited by a plan: then pos-api answers it.
  const hasErp = !activeServiceTags || activeServiceTags.includes('erp');
  return async () => {
    if (!hasErp || !tenantId || !isEffectivelyOnline()) return NOT_FOLLOWED;
    try {
      return await findShiftPlace((location) => shiftsApi.clockCheck(tenantId, location));
    } catch {
      return { check: { follows: false, counts: false, unavailable: true } };
    }
  };
}

/** Starts the caller's shift and returns what is known about the place. */
export function useStartShift() {
  const findPlace = useFindShiftPlace();
  const openShift = useOpenShift();
  return useMutation({
    mutationFn: async (openingFloat: number) => {
      const place = await findPlace();
      await openShift.mutateAsync({ opening_float: openingFloat, location: place.location });
      return place;
    },
  });
}

/** Says that the shift started and whether that clocked the person in. */
export function announceStart(place: ShiftPlace) {
  const note = startedNote(place);
  if (note.tone === 'warning') toast.warning(note.title, { description: note.detail, duration: 12_000 });
  else toast.success(note.title, { description: note.detail });
}

/** While `open`, looks up what ending the shift here does to the caller's attendance. */
export function useShiftEnding(open: boolean) {
  const tenantId = useTenantId() ?? '';
  const findPlace = useFindShiftPlace();
  const { data, isFetching } = useQuery({
    queryKey: ['shift-ending', tenantId],
    queryFn: findPlace,
    enabled: open,
    staleTime: 0,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const checking = open && (isFetching || !data);
  return {
    checking,
    location: checking ? undefined : data?.location,
    note: checking ? 'Checking whether this also clocks you out…' : data && endingNote(data),
  };
}
