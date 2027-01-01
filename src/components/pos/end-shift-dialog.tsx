'use client';

import { toast } from 'sonner';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { useShiftEnding } from '@/hooks/use-shift-clock';
import { useCloseShift } from '@/hooks/useShifts';
import { apiErrorMessage } from '@/lib/api/error-message';
import type { ShiftCloseResult } from '@/lib/api/shifts';

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** True when the caller signs the person out after the shift, so the question can say it. */
  signsOut?: boolean;
  onEnded?: (result: ShiftCloseResult) => void | Promise<void>;
}

/** Asks before a shift without a cash count ends, and says whether that also clocks the person out. */
export function EndShiftDialog({ open, onOpenChange, signsOut = false, onEnded }: Props) {
  const { checking, location, note } = useShiftEnding(open);
  const closeShift = useCloseShift();

  async function end() {
    try {
      const result = await closeShift.mutateAsync({ closing_float: 0, location });
      if (!signsOut) toast.success('Shift ended');
      await onEnded?.(result);
    } catch (e) {
      toast.error(await apiErrorMessage(e, 'Failed to end shift'));
    }
  }

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title="End your shift?"
      description={[note, signsOut ? 'You will be signed out of the till.' : ''].filter(Boolean).join(' ') || undefined}
      confirmLabel="End shift"
      cancelLabel="Keep working"
      variant="warning"
      confirmDisabled={checking}
      loading={closeShift.isPending}
      onConfirm={() => void end()}
    />
  );
}
