/**
 * Close-of-day deposit instruction (C10) and variance reason codes (C6), the shapes. treasury-api
 * owns both; pos-api passes them through on the drawer, shift and day closes. A close without
 * them (feature off, treasury down) looks exactly as before. Pure, so node tests cover it.
 */
export interface DepositInstructionLine {
  label: string;
  kind?: string;
  destination_account_id?: string;
  required: number;
  instructed: number;
  carried_in?: number;
  shortfall: number;
  carry_forward?: boolean;
}

export interface DepositInstruction {
  business_date?: string;
  takings?: number;
  deposit_total: number;
  shortfall_total: number;
  available_for_purchases: number;
  lines: DepositInstructionLine[];
}

export interface VarianceReason {
  code: string;
  label: string;
  applies_to?: string[];
  requires_note?: boolean;
  waives?: boolean;
}

export type CloseKind = 'drawer_close' | 'daily_close';

/** The instruction from a close response, or null when there is none to show. */
export function instructionFrom(res: unknown): DepositInstruction | null {
  const inst = (res as { deposit_instruction?: DepositInstruction | null } | null)?.deposit_instruction;
  if (!inst || !Array.isArray(inst.lines)) return null;
  return inst;
}
