'use client';

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Loader2, Repeat } from 'lucide-react';
import { ModuleGate } from '@/components/auth/module-gate';
import { ModuleUnavailablePage } from '@/components/auth/module-unavailable';
import { Card, CardContent } from '@/components/ui/base';
import { apiClient } from '@/lib/api/client';
import { useTenantId } from '@/hooks/useTenantId';
import { useEffectiveOutletID } from '@/hooks/usePOS';
import { usePOSSettings } from '@/hooks/usePOSSettings';
import { cn, formatCurrency } from '@/lib/utils';

interface SubstitutionRow {
  outlet_id: string;
  requested_item_id: string;
  requested_name: string;
  sold_item_id: string;
  sold_name: string;
  lines: number;
  quantity: number;
  amount: number;
}

type Period = 'week' | 'month' | 'quarter';
const LABELS: Record<Period, string> = { week: 'Last 7 days', month: 'This month', quarter: 'Last 90 days' };

function range(p: Period) {
  const now = new Date();
  const fmt = (d: Date) => d.toISOString().slice(0, 10);
  if (p === 'week') { const s = new Date(now); s.setDate(now.getDate() - 6); return { from: fmt(s), to: fmt(now) }; }
  if (p === 'quarter') { const s = new Date(now); s.setDate(now.getDate() - 89); return { from: fmt(s), to: fmt(now) }; }
  return { from: fmt(new Date(now.getFullYear(), now.getMonth(), 1)), to: fmt(now) };
}

/**
 * Substitutions (C37): items sold in place of the one the customer asked for, per branch, so
 * buying can see which items keep running short and what sells instead.
 */
function SubstitutionsContent() {
  const tenantId = useTenantId() ?? '';
  const outletId = useEffectiveOutletID() || undefined;
  const [period, setPeriod] = useState<Period>('month');
  const { from, to } = range(period);
  const { data: posSettings } = usePOSSettings();
  const currency = (posSettings as { currency?: string } | undefined)?.currency ?? 'KES';
  const { data, isLoading } = useQuery({
    queryKey: ['pos-substitutions', tenantId, from, to, outletId],
    queryFn: () => apiClient.get<{ rows: SubstitutionRow[] }>(`/api/v1/${tenantId}/pos/reports/substitutions`, {
      from, to, ...(outletId ? { outlet_id: outletId } : {}),
    }),
    enabled: !!tenantId,
  });
  const rows = data?.rows ?? [];

  return (
    <div className="p-6 space-y-6">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div className="flex items-center gap-3">
          <div className="h-10 w-10 rounded-xl bg-primary/10 flex items-center justify-center"><Repeat className="h-5 w-5 text-primary" /></div>
          <div>
            <h1 className="text-2xl font-bold">Substitutions</h1>
            <p className="text-sm text-muted-foreground mt-0.5">What sold in place of the item the customer asked for</p>
          </div>
        </div>
        <div className="flex gap-2">
          {(Object.keys(LABELS) as Period[]).map((p) => (
            <button key={p} onClick={() => setPeriod(p)}
              className={cn('px-4 py-2 rounded-xl text-sm font-medium transition-colors',
                period === p ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground hover:bg-muted/80')}>
              {LABELS[p]}
            </button>
          ))}
        </div>
      </div>
      {isLoading ? (
        <div className="flex items-center justify-center h-48"><Loader2 className="h-8 w-8 animate-spin text-primary" /></div>
      ) : rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">No substitutions in this period.</p>
      ) : (
        <Card>
          <CardContent className="p-0 overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-muted/40 text-xs text-muted-foreground">
                <tr>
                  <th className="p-3 text-left">Asked for</th>
                  <th className="p-3 text-left">Sold instead</th>
                  <th className="p-3 text-right">Times</th>
                  <th className="p-3 text-right">Quantity</th>
                  <th className="p-3 text-right">Sales</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {rows.map((r) => (
                  <tr key={`${r.outlet_id}-${r.requested_item_id}-${r.sold_item_id}`}>
                    <td className="p-3">{r.requested_name || r.requested_item_id.slice(0, 8)}</td>
                    <td className="p-3">{r.sold_name}</td>
                    <td className="p-3 text-right">{r.lines}</td>
                    <td className="p-3 text-right">{r.quantity}</td>
                    <td className="p-3 text-right">{formatCurrency(r.amount, currency)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </CardContent>
        </Card>
      )}
    </div>
  );
}

export default function SubstitutionsReportPage() {
  return (
    <ModuleGate moduleKey="reports" fallback={<ModuleUnavailablePage />}>
      <SubstitutionsContent />
    </ModuleGate>
  );
}
