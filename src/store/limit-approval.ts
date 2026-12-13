import { create } from 'zustand';
import type { LimitApprovalInfo } from '@/lib/approvals/limit-approval';

interface LimitApprovalState {
  info: LimitApprovalInfo | null;
  show: (info: LimitApprovalInfo) => void;
  close: () => void;
}

/** The cashier-limit approval modal (C32), opened from the api client's 422 handler. */
export const useLimitApproval = create<LimitApprovalState>((set) => ({
  info: null,
  show: (info) => set({ info }),
  close: () => set({ info: null }),
}));
