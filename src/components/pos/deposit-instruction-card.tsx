'use client';

import { useQuery } from '@tanstack/react-query';
import { Landmark } from 'lucide-react';
import { formatCurrency } from '@/lib/utils';
import { useTenantId } from '@/hooks/useTenantId';
import { cashControlApi, type CloseKind, type DepositInstruction } from '@/lib/api/cash-control';

/**
 * The day's deposit instruction after a close (C10): how much goes to which account, the shortfall
 * carried forward and what is left for purchases. Rendered only when treasury gave one.
 */
export function DepositInstructionCard({ instruction, currency }: { instruction: DepositInstruction; currency: string }) {
  const money = (n: number) => formatCurrency(n || 0, currency);
  return (
    <div className="rounded-xl border border-border p-4 space-y-3">
      <div className="flex items-center gap-2">
        <Landmark className="h-4 w-4 text-primary" />
        <h3 className="font-semibold text-sm">Deposit instruction{instruction.business_date ? ` for ${instruction.business_date}` : ''}</h3>
      </div>
      <div className="divide-y divide-border text-sm">
        {instruction.lines.map((l, i) => (
          <div key={`${l.label}-${i}`} className="flex items-center justify-between py-1.5">
            <span>{l.label}</span>
            <span className="text-right">
              <span className="font-medium">{money(l.instructed)}</span>
              {l.shortfall > 0 && <span className="block text-[11px] text-amber-700">short {money(l.shortfall)}{l.carry_forward ? ', carried forward' : ''}</span>}
            </span>
          </div>
        ))}
      </div>
      <div className="grid grid-cols-3 gap-2 text-xs">
        <div className="rounded-lg bg-accent/20 p-2"><p className="text-muted-foreground">Deposit</p><p className="font-bold text-sm">{money(instruction.deposit_total)}</p></div>
        <div className="rounded-lg bg-accent/20 p-2"><p className="text-muted-foreground">Carried forward</p><p className="font-bold text-sm">{money(instruction.shortfall_total)}</p></div>
        <div className="rounded-lg bg-accent/20 p-2"><p className="text-muted-foreground">For purchases</p><p className="font-bold text-sm">{money(instruction.available_for_purchases)}</p></div>
      </div>
    </div>
  );
}

/** Treasury's variance reason codes (C6) for a close; empty when the tenant has none. */
export function useVarianceReasons(appliesTo: CloseKind, enabled = true) {
  const tenantId = useTenantId() ?? '';
  return useQuery({
    queryKey: ['variance-reasons', tenantId, appliesTo],
    queryFn: () => cashControlApi.varianceReasons(tenantId, appliesTo),
    enabled: enabled && !!tenantId,
    staleTime: 5 * 60_000,
  });
}
