'use client';

import { Suspense, useMemo, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Loader2, RefreshCw, ShieldCheck, X } from 'lucide-react';
import { toast } from 'sonner';
import { useTenantId } from '@/hooks/useTenantId';
import { usePermissions } from '@/hooks/usePermissions';
import { approvalsApi, type ApprovalRequestView } from '@/lib/api/approvals';
import { LIMIT_ACTION_LABELS } from '@/lib/approvals/limit-approval';
import { OfflineFollowups } from '@/components/pos/sync-monitor/offline-followups';
import { OffSystemSheets } from '@/components/pos/off-system/off-system-sheets';
import { useTenantSetting } from '@/hooks/use-tenant-settings';

type Tab = 'inbox' | 'mine' | 'offline' | 'off_system';

const STATUS_TONE: Record<string, string> = {
  pending: 'bg-amber-500/10 text-amber-700',
  approved: 'bg-emerald-500/10 text-emerald-700',
  consumed: 'bg-emerald-500/10 text-emerald-700',
  declined: 'bg-red-500/10 text-red-700',
  cancelled: 'bg-muted text-muted-foreground',
  expired: 'bg-muted text-muted-foreground',
};

/**
 * Approvals (C32, C11, C13): the ladder inbox with Approve and Decline, the signed-in person's
 * own requests, offline sales held for review, and off-system receipt sheets when the tenant uses
 * them. Every decision is audited in pos-api.
 */
export default function ApprovalsPage() {
  return (
    <Suspense fallback={null}>
      <ApprovalsContent />
    </Suspense>
  );
}

function ApprovalsContent() {
  const tenantId = useTenantId() ?? '';
  const { can } = usePermissions();
  const canManage = can('pos.orders.manage');
  const offSystem = useTenantSetting<{ enabled?: boolean }>('pos.off_system_receipts');
  // ?tab= deep links (the oversell toast opens Offline sales).
  const search = useSearchParams();
  const [tab, setTab] = useState<Tab>(() => {
    const t = search?.get('tab');
    return t === 'mine' || t === 'offline' || t === 'off_system' ? t : 'inbox';
  });

  const tabs = useMemo(() => {
    const list: Array<{ id: Tab; label: string }> = [
      { id: 'inbox', label: 'To approve' },
      { id: 'mine', label: 'My requests' },
    ];
    if (canManage) list.push({ id: 'offline', label: 'Offline sales' });
    if (offSystem.data?.value?.enabled) list.push({ id: 'off_system', label: 'Off-system receipts' });
    return list;
  }, [canManage, offSystem.data?.value?.enabled]);

  return (
    <div className="p-6 space-y-5">
      <div className="flex items-center gap-3">
        <div className="h-10 w-10 rounded-xl bg-primary/10 flex items-center justify-center">
          <ShieldCheck className="h-5 w-5 text-primary" />
        </div>
        <div>
          <h1 className="text-2xl font-bold">Approvals</h1>
          <p className="text-sm text-muted-foreground mt-0.5">
            Actions beyond a till&apos;s limits, offline sales held for review and off-system receipts.
          </p>
        </div>
      </div>

      <div className="flex gap-1 bg-accent/10 p-1 rounded-lg w-fit">
        {tabs.map((t) => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            className={`px-3 py-1.5 text-sm font-medium rounded-md ${tab === t.id ? 'bg-card shadow-sm' : 'text-muted-foreground'}`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {tab === 'inbox' && <RequestList tenantId={tenantId} mine={false} />}
      {tab === 'mine' && <RequestList tenantId={tenantId} mine />}
      {tab === 'offline' && canManage && <OfflineFollowups tenantID={tenantId} canManage={canManage} />}
      {tab === 'off_system' && <OffSystemSheets tenantId={tenantId} />}
    </div>
  );
}

function RequestList({ tenantId, mine }: { tenantId: string; mine: boolean }) {
  const qc = useQueryClient();
  const [status, setStatus] = useState(mine ? '' : 'pending');
  const key = ['approval-requests', tenantId, mine, status];
  const { data = [], isLoading, refetch, isFetching } = useQuery({
    queryKey: key,
    queryFn: () => approvalsApi.list(tenantId, { mine, status: status || undefined }),
    enabled: !!tenantId,
    refetchInterval: 30_000,
  });
  const [declining, setDeclining] = useState<ApprovalRequestView | null>(null);
  const [declineReason, setDeclineReason] = useState('');

  const approve = useMutation({
    mutationFn: (r: ApprovalRequestView) => approvalsApi.approve(tenantId, r.id, { method: 'session' }),
    onSuccess: (r) => {
      toast.success(r.status === 'approved' ? 'Approved' : `Approved at this level. Next: ${r.current_level_label ?? 'next approver'}`);
      void qc.invalidateQueries({ queryKey: ['approval-requests', tenantId] });
    },
    onError: (e) => toast.error((e as { normalizedMessage?: string })?.normalizedMessage ?? 'Could not approve'),
  });
  const decline = useMutation({
    mutationFn: ({ r, reason }: { r: ApprovalRequestView; reason: string }) => approvalsApi.decline(tenantId, r.id, reason),
    onSuccess: () => {
      toast.success('Declined');
      setDeclining(null); setDeclineReason('');
      void qc.invalidateQueries({ queryKey: ['approval-requests', tenantId] });
    },
    onError: (e) => toast.error((e as { normalizedMessage?: string })?.normalizedMessage ?? 'Could not decline'),
  });
  const cancel = useMutation({
    mutationFn: (r: ApprovalRequestView) => approvalsApi.cancel(tenantId, r.id),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['approval-requests', tenantId] }),
    onError: (e) => toast.error((e as { normalizedMessage?: string })?.normalizedMessage ?? 'Could not cancel'),
  });

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <select
          value={status}
          onChange={(e) => setStatus(e.target.value)}
          className="h-9 rounded-lg border border-border bg-background px-2 text-sm"
        >
          {mine && <option value="">All</option>}
          <option value="pending">Pending</option>
          <option value="approved">Approved</option>
          <option value="consumed">Used</option>
          <option value="declined">Declined</option>
          <option value="cancelled">Cancelled</option>
          <option value="expired">Expired</option>
        </select>
        <button
          onClick={() => refetch()}
          disabled={isFetching}
          aria-label="Refresh"
          className="h-9 w-9 rounded-lg border border-border flex items-center justify-center disabled:opacity-50"
        >
          <RefreshCw className={`h-4 w-4 ${isFetching ? 'animate-spin' : ''}`} />
        </button>
      </div>

      {isLoading ? (
        <p className="text-sm text-muted-foreground flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" /> Loading</p>
      ) : data.length === 0 ? (
        <p className="text-sm text-muted-foreground">{mine ? 'You have no requests here.' : 'Nothing waiting for you.'}</p>
      ) : (
        <div className="rounded-xl border border-border divide-y divide-border">
          {data.map((r) => (
            <div key={r.id} className="p-4 flex flex-wrap items-start gap-3">
              <div className="flex-1 min-w-55 space-y-1">
                <div className="flex items-center gap-2">
                  <span className="font-semibold text-sm">{LIMIT_ACTION_LABELS[r.action] ?? r.action}</span>
                  {r.amount > 0 && <span className="text-sm">{r.currency || ''} {r.amount.toFixed(2)}</span>}
                  <span className={`text-[11px] px-2 py-0.5 rounded-full ${STATUS_TONE[r.status] ?? ''}`}>{r.status}</span>
                  {r.critical && <span className="text-[11px] px-2 py-0.5 rounded-full bg-red-500/10 text-red-700">critical</span>}
                </div>
                <p className="text-xs text-muted-foreground">
                  {r.requested_by_name || 'Staff'} · {new Date(r.created_at).toLocaleString()}
                  {r.status === 'pending' && r.current_level_label ? ` · waiting for ${r.current_level_label}` : ''}
                </p>
                {r.reason && <p className="text-sm">{r.reason}</p>}
                {r.approvals && r.approvals.length > 0 && (
                  <p className="text-xs text-muted-foreground">
                    Approved by {r.approvals.map((a) => a.name || 'approver').join(', ')}
                  </p>
                )}
                {r.decline_reason && <p className="text-xs text-red-700">Declined: {r.decline_reason}</p>}
              </div>
              <div className="flex gap-2">
                {!mine && r.can_decide && (
                  <>
                    <button
                      onClick={() => approve.mutate(r)}
                      disabled={approve.isPending}
                      className="h-9 px-3 rounded-lg bg-emerald-600 text-white text-sm font-medium flex items-center gap-1 disabled:opacity-50"
                    >
                      <Check className="h-4 w-4" /> Approve
                    </button>
                    <button
                      onClick={() => { setDeclining(r); setDeclineReason(''); }}
                      className="h-9 px-3 rounded-lg border border-red-300 text-red-700 text-sm font-medium flex items-center gap-1"
                    >
                      <X className="h-4 w-4" /> Decline
                    </button>
                  </>
                )}
                {mine && r.status === 'pending' && (
                  <button
                    onClick={() => cancel.mutate(r)}
                    disabled={cancel.isPending}
                    className="h-9 px-3 rounded-lg border border-border text-sm disabled:opacity-50"
                  >
                    Cancel
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {declining && (
        <div className="fixed inset-0 z-50 flex items-center justify-center">
          <div className="fixed inset-0 bg-black/50" onClick={() => setDeclining(null)} />
          <div className="relative z-51 w-full max-w-sm mx-4 bg-card border border-border rounded-2xl p-5 space-y-3">
            <h3 className="font-semibold text-sm">Decline {LIMIT_ACTION_LABELS[declining.action] ?? declining.action}</h3>
            <textarea
              value={declineReason}
              onChange={(e) => setDeclineReason(e.target.value.slice(0, 300))}
              placeholder="Reason (the requester sees it)"
              rows={3}
              className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm"
            />
            <div className="flex gap-2 justify-end">
              <button onClick={() => setDeclining(null)} className="h-9 px-3 rounded-lg border border-border text-sm">Back</button>
              <button
                onClick={() => decline.mutate({ r: declining, reason: declineReason.trim() })}
                disabled={declineReason.trim().length < 3 || decline.isPending}
                className="h-9 px-3 rounded-lg bg-red-600 text-white text-sm disabled:opacity-50"
              >
                Decline
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
