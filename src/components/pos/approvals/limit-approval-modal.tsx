'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { CheckCircle2, Loader2, ShieldAlert, X, XCircle } from 'lucide-react';
import { toast } from 'sonner';
import { ApprovalDialog, type ApprovalResult } from '@/components/pos/approval-dialog';
import { approvalsApi, type ApprovalRequestView } from '@/lib/api/approvals';
import { approvedRequests, LIMIT_ACTION_LABELS, type LimitApprovalInfo } from '@/lib/approvals/limit-approval';
import { useLimitApproval } from '@/store/limit-approval';
import { useTenantId } from '@/hooks/useTenantId';
import { useAuthStore } from '@/store/auth';

/** The step-up action pos-api accepts for deciding a ladder request on the spot. */
const APPROVAL_REQUEST_ACTION = 'approval.request';

/** Bounded status checks while the request waits for an approver elsewhere: backoff, then stop. */
const POLL_DELAYS_MS = [3_000, 5_000, 8_000, 13_000, 20_000, 30_000];
const MAX_POLLS = 20;

/**
 * An action beyond the till's cashier limit (C32). The cashier gives a reason and raises an
 * approval request that pos-api routes through the tenant's approval ladder (branch manager, HQ
 * accounts or brand manager, owner for critical actions). An approver present at the till
 * approves on the spot with their staff card, PIN or a one-time code; otherwise the request waits
 * in the approvals inbox. Once approved, the cashier repeats the action and the request is used.
 */
export function LimitApprovalModal() {
  const info = useLimitApproval((s) => s.info);
  const close = useLimitApproval((s) => s.close);
  // A fresh dialog per gated action: remounting resets its state and stops any status checks.
  if (!info) return null;
  return <LimitApprovalDialog key={`${info.action}:${info.amount}:${info.message}`} info={info} close={close} />;
}

function LimitApprovalDialog({ info, close }: { info: LimitApprovalInfo; close: () => void }) {
  const tenantId = useTenantId() ?? '';
  const outletId = useAuthStore((s) => s.selectedOutletId || s.outlet?.id || '');

  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [request, setRequest] = useState<ApprovalRequestView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [approveOpen, setApproveOpen] = useState(false);
  const pollRef = useRef<{ stop: boolean; timer?: ReturnType<typeof setTimeout> }>({ stop: true });

  const stopPolling = useCallback(() => {
    pollRef.current.stop = true;
    if (pollRef.current.timer) clearTimeout(pollRef.current.timer);
  }, []);

  useEffect(() => stopPolling, [stopPolling]);

  const settle = useCallback((r: ApprovalRequestView) => {
    setRequest(r);
    if (r.status === 'approved') {
      stopPolling();
      approvedRequests.set(r.id, r.action);
      toast.success('Approved. Repeat the action to finish it.');
      close();
    } else if (r.status !== 'pending') {
      stopPolling();
    }
  }, [close, stopPolling]);

  const startPolling = useCallback((id: string) => {
    stopPolling();
    const state = { stop: false } as { stop: boolean; timer?: ReturnType<typeof setTimeout> };
    pollRef.current = state;
    let n = 0;
    const tick = async () => {
      if (state.stop || n >= MAX_POLLS) return;
      try {
        settle(await approvalsApi.get(tenantId, id));
      } catch {
        // transient; the next tick retries until the bound
      }
      n++;
      if (!state.stop && n < MAX_POLLS) {
        state.timer = setTimeout(tick, POLL_DELAYS_MS[Math.min(n, POLL_DELAYS_MS.length - 1)]);
      }
    };
    state.timer = setTimeout(tick, POLL_DELAYS_MS[0]);
  }, [settle, stopPolling, tenantId]);

  const label = LIMIT_ACTION_LABELS[info.action] ?? info.action;

  async function raise() {
    if (reason.trim().length < 3) { setError('Give a short reason for the approver'); return; }
    setBusy(true); setError(null);
    try {
      const r = await approvalsApi.create(tenantId, {
        action: info.action,
        amount: info.amount,
        outlet_id: info.outletId || outletId || undefined,
        device_id: info.deviceId,
        reason: reason.trim(),
        context: { percent: info.percent, limit: info.message },
      });
      setRequest(r);
      if (r.status === 'pending') startPolling(r.id);
      else settle(r);
    } catch (e) {
      setError((e as { normalizedMessage?: string })?.normalizedMessage ?? 'Could not raise the approval request');
    } finally { setBusy(false); }
  }

  async function approveHere(result: ApprovalResult) {
    if (!request) return;
    setApproveOpen(false); setBusy(true); setError(null);
    try {
      const r = await approvalsApi.approve(tenantId, request.id, result.approvalToken
        ? { method: 'pin', approval_token: result.approvalToken, outlet_id: outletId || undefined }
        : { method: 'code', approval_code: result.code, outlet_id: outletId || undefined });
      settle(r);
      if (r.status === 'pending') toast.message(`Approved at this level. Next: ${r.current_level_label ?? 'the next approver'}.`);
    } catch (e) {
      setError((e as { normalizedMessage?: string })?.normalizedMessage ?? 'Those approval details were not accepted');
    } finally { setBusy(false); }
  }

  async function cancel() {
    stopPolling();
    if (request?.status === 'pending') {
      try { await approvalsApi.cancel(tenantId, request.id); } catch { /* it expires on its own */ }
    }
    close();
  }

  const route = request?.level_labels?.length ? request.level_labels : info.levels;

  return (
    <>
      <div className="fixed inset-0 z-[58] flex items-center justify-center">
        <div className="fixed inset-0 bg-black/60 backdrop-blur-sm" onClick={() => { if (!request) close(); }} />
        <div className="relative z-[59] w-full max-w-md mx-4 bg-card border border-border rounded-2xl shadow-xl p-5 space-y-4">
          <div className="flex items-center justify-between">
            <h3 className="font-bold text-sm flex items-center gap-2">
              <ShieldAlert className="h-4 w-4 text-amber-500" /> {label} needs approval
            </h3>
            <button onClick={cancel} aria-label="Close" className="text-muted-foreground hover:text-foreground"><X className="h-4 w-4" /></button>
          </div>
          <p className="text-xs text-muted-foreground">{info.message}</p>
          <div className="text-xs rounded-lg bg-accent/10 p-3 space-y-1">
            <div>Approval route: <span className="font-semibold">{route.join(' then ') || 'Branch manager'}</span></div>
            {info.approvalsPerLevel > 1 && <div>{info.approvalsPerLevel} approvers needed at each level</div>}
            {info.critical && <div className="text-amber-600">Critical action: the owner approves last.</div>}
          </div>

          {!request && (
            <>
              <textarea
                value={reason}
                onChange={(e) => setReason(e.target.value.slice(0, 300))}
                placeholder="Reason for the approver"
                rows={2}
                className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary/40"
              />
              <button
                onClick={raise}
                disabled={busy}
                className="w-full py-2.5 rounded-xl bg-primary text-primary-foreground text-sm font-semibold disabled:opacity-50 flex items-center justify-center gap-2"
              >
                {busy && <Loader2 className="h-4 w-4 animate-spin" />} Request approval
              </button>
            </>
          )}

          {request?.status === 'pending' && (
            <div className="space-y-3">
              <p className="text-sm flex items-center gap-2">
                <Loader2 className="h-4 w-4 animate-spin text-primary" />
                Waiting for {request.current_level_label || 'an approver'}
                {request.approvals_per_level > 1 ? ` (${request.approvals?.filter((a) => a.level === request.levels[request.current_level]).length ?? 0}/${request.approvals_per_level})` : ''}
              </p>
              <button
                onClick={() => setApproveOpen(true)}
                disabled={busy}
                className="w-full py-2.5 rounded-xl bg-primary text-primary-foreground text-sm font-semibold disabled:opacity-50"
              >
                Approve here (card, PIN or code)
              </button>
              <p className="text-[11px] text-muted-foreground">An approver elsewhere can also approve it from the Approvals inbox.</p>
            </div>
          )}

          {request?.status === 'declined' && (
            <p className="text-sm text-destructive flex items-center gap-2">
              <XCircle className="h-4 w-4" /> Declined{request.decline_reason ? `: ${request.decline_reason}` : ''}
            </p>
          )}
          {request && !['pending', 'declined', 'approved'].includes(request.status) && (
            <p className="text-sm text-muted-foreground">This request is {request.status}.</p>
          )}
          {request?.status === 'approved' && (
            <p className="text-sm text-emerald-600 flex items-center gap-2"><CheckCircle2 className="h-4 w-4" /> Approved</p>
          )}

          {error && <p className="text-xs text-destructive">{error}</p>}
          {request && (
            <button onClick={cancel} className="w-full py-2 rounded-xl border border-border text-sm">
              {request.status === 'pending' ? 'Cancel request' : 'Close'}
            </button>
          )}
        </div>
      </div>
      <ApprovalDialog
        open={approveOpen}
        action={APPROVAL_REQUEST_ACTION}
        description={`Approve: ${label}${info.amount ? ` of ${info.amount.toFixed(2)}` : ''}`}
        confirmLabel="Approve"
        onApproved={approveHere}
        onClose={() => setApproveOpen(false)}
      />
    </>
  );
}
