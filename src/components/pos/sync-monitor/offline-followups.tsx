'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { apiClient } from '@/lib/api/client';
import { getOversellReport, type OversellReport } from '@/lib/sync/oversell-report';

interface ReviewFlag { check: string; reason: string }
interface ReviewRow {
  id: string;
  order_number: string;
  total_amount: number;
  currency: string;
  offline_created_at?: string;
  review?: { status: string; flags?: ReviewFlag[] };
  offline?: { rung_up_by_name?: string };
}

const CHECK_LABELS: Record<string, string> = {
  'order.discount_override': 'Discount above the limit',
  'order.adjustment': 'Tax or charges added without approval',
  'price.override': 'Price below the allowed price',
  promotion_limit_reached: 'Promotion already used up',
  'cashier_limit.discount': 'Discount above this till\'s limit',
};

/**
 * Follow-ups after offline selling (C13 items 4 and 10): sales the server accepted but flagged
 * because a late check failed on replay, and items that went below zero once the queue drained.
 * Every flagged row carries its resolution: Accept with a note (audited) or open the sale to void
 * it; oversold items link to the stock screens and can be refreshed.
 */
export function OfflineFollowups({ tenantID, canManage }: { tenantID: string; canManage: boolean }) {
  const params = useParams<{ orgSlug: string }>();
  const qc = useQueryClient();
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [oversell, setOversell] = useState<OversellReport | undefined>();

  useEffect(() => {
    if (!tenantID) return;
    void getOversellReport(tenantID).then(setOversell);
  }, [tenantID]);

  const review = useQuery({
    queryKey: ['pos-offline-review', tenantID],
    enabled: !!tenantID && canManage,
    queryFn: async () => {
      const res: any = await apiClient.get(`/api/v1/${tenantID}/pos/orders/offline-review`);
      return (res?.data ?? []) as ReviewRow[];
    },
  });

  const resolve = useMutation({
    mutationFn: async ({ id, resolution }: { id: string; resolution: 'accepted' | 'voided' }) =>
      apiClient.post(`/api/v1/${tenantID}/pos/orders/${id}/offline-review/resolve`, { resolution, note: notes[id] ?? '' }),
    onSuccess: () => {
      toast.success('Review saved');
      void qc.invalidateQueries({ queryKey: ['pos-offline-review', tenantID] });
    },
    onError: (e: any) => toast.error(e?.response?.data?.error ?? 'Could not save the review'),
  });

  const rows = review.data ?? [];
  const over = oversell?.items ?? [];
  if (rows.length === 0 && over.length === 0) return null;

  return (
    <section className="rounded-2xl border border-amber-300/60 bg-card overflow-hidden">
      <h2 className="px-4 py-3 border-b border-border text-sm font-bold">After offline selling</h2>

      {rows.length > 0 && (
        <div className="divide-y divide-border/60">
          <p className="px-4 pt-3 text-xs text-muted-foreground">
            These sales were made offline and kept as sold, but a check failed when they synced.
            Accept each with a note, or open it to void it.
          </p>
          {rows.map((r) => (
            <div key={r.id} className="px-4 py-3 flex flex-col gap-2 md:flex-row md:items-center">
              <div className="flex-1 min-w-0">
                <div className="font-medium">
                  #{r.order_number} <span className="text-muted-foreground tabular-nums">{r.currency} {r.total_amount.toFixed(2)}</span>
                </div>
                <ul className="text-xs text-amber-700 dark:text-amber-400">
                  {(r.review?.flags ?? []).map((f, i) => (
                    <li key={i}>{CHECK_LABELS[f.check] ?? f.check}: {f.reason}</li>
                  ))}
                </ul>
                {r.offline?.rung_up_by_name && (
                  <div className="text-xs text-muted-foreground">Rung up by {r.offline.rung_up_by_name}</div>
                )}
              </div>
              <input
                className="rounded-md border border-border bg-background px-2 py-1 text-sm md:w-56"
                placeholder="Note (required)"
                value={notes[r.id] ?? ''}
                onChange={(e) => setNotes((n) => ({ ...n, [r.id]: e.target.value }))}
              />
              <div className="flex gap-2">
                <button
                  type="button"
                  className="rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground disabled:opacity-50"
                  disabled={!notes[r.id]?.trim() || resolve.isPending}
                  onClick={() => resolve.mutate({ id: r.id, resolution: 'accepted' })}
                >
                  Accept
                </button>
                <Link
                  href={`/${params.orgSlug}/orders/${r.id}`}
                  className="rounded-md border border-border px-3 py-1.5 text-sm"
                >
                  Open to void
                </Link>
                <button
                  type="button"
                  className="rounded-md border border-border px-3 py-1.5 text-sm disabled:opacity-50"
                  disabled={!notes[r.id]?.trim() || resolve.isPending}
                  title="Close the review after voiding the sale"
                  onClick={() => resolve.mutate({ id: r.id, resolution: 'voided' })}
                >
                  Mark voided
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {over.length > 0 && (
        <div className="border-t border-border">
          <p className="px-4 pt-3 text-xs text-muted-foreground">
            Sold below zero while offline (checked {new Date(oversell!.at).toLocaleString()}). Recount or receive stock for these items.
          </p>
          <table className="w-full text-sm mt-2">
            <tbody>
              {over.map((i) => (
                <tr key={i.sku} className="border-t border-border/60">
                  <td className="px-4 py-2">{i.name}</td>
                  <td className="px-4 py-2 text-muted-foreground">{i.sku}</td>
                  <td className="px-4 py-2 text-right tabular-nums text-red-600">{i.stock}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="px-4 py-3 flex gap-2">
            <button
              type="button"
              className="rounded-md border border-border px-3 py-1.5 text-sm"
              onClick={() => window.dispatchEvent(new CustomEvent('pos:offline-drained', { detail: { synced: 0 } }))}
            >
              Refresh stock
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
