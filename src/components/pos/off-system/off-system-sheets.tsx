'use client';

import { useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, ArrowLeft, Camera, Check, Loader2, Pencil, Plus, Scale, Send, Trash2, Upload, X } from 'lucide-react';
import { toast } from 'sonner';
import { usePermissions } from '@/hooks/usePermissions';
import {
  offSystemApi, OFF_SYSTEM_FLAG_LABELS, type OffSystemLine, type OffSystemLineInput, type OffSystemSheet,
} from '@/lib/api/off-system';

const errMsg = (e: unknown, fallback: string) => (e as { normalizedMessage?: string })?.normalizedMessage ?? fallback;
const money = (n?: number | null) => (n == null ? '-' : n.toFixed(2));
const input = 'w-full rounded-lg border border-border bg-background px-3 py-2 text-sm';

const STATUS_TONE: Record<string, string> = {
  draft: 'bg-muted text-muted-foreground',
  submitted: 'bg-amber-500/10 text-amber-700',
  returned: 'bg-orange-500/10 text-orange-700',
  approved: 'bg-emerald-500/10 text-emerald-700',
  rejected: 'bg-red-500/10 text-red-700',
};

/**
 * Off-system receipt sheets (C11). Staff capture the receipt book page (photo plus one line per
 * receipt) and submit it; an approver fixes flagged lines (audited with before and after),
 * reconciles totals, asks for a new photo version or rejects with a reason, and approves. Approval
 * posts each line as a sale on the sheet's business date and hard-deletes every photo version.
 */
export function OffSystemSheets({ tenantId }: { tenantId: string }) {
  const [openId, setOpenId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [status, setStatus] = useState('');
  const { data = [], isLoading } = useQuery({
    queryKey: ['off-system-sheets', tenantId, status],
    queryFn: () => offSystemApi.list(tenantId, status || undefined),
    enabled: !!tenantId,
  });

  if (openId) return <SheetDetail tenantId={tenantId} id={openId} onBack={() => setOpenId(null)} />;
  if (creating) return <NewSheet tenantId={tenantId} onDone={(id) => { setCreating(false); if (id) setOpenId(id); }} />;

  return (
    <div className="space-y-3">
      <div className="flex gap-2 items-center">
        <select value={status} onChange={(e) => setStatus(e.target.value)} className="h-9 rounded-lg border border-border bg-background px-2 text-sm">
          <option value="">All</option>
          <option value="draft">Draft</option>
          <option value="submitted">Waiting for approval</option>
          <option value="returned">New version requested</option>
          <option value="approved">Approved</option>
          <option value="rejected">Rejected</option>
        </select>
        <button onClick={() => setCreating(true)} className="h-9 px-3 rounded-lg bg-primary text-primary-foreground text-sm flex items-center gap-1">
          <Plus className="h-4 w-4" /> New sheet
        </button>
      </div>
      {isLoading ? (
        <p className="text-sm text-muted-foreground flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" /> Loading</p>
      ) : data.length === 0 ? (
        <p className="text-sm text-muted-foreground">No sheets yet.</p>
      ) : (
        <div className="rounded-xl border border-border divide-y divide-border">
          {data.map((s) => {
            const x = s as OffSystemSheet & { line_count?: number; lines_total?: number; flagged_lines?: number };
            return (
              <button key={s.id} onClick={() => setOpenId(s.id)} className="w-full text-left p-4 flex flex-wrap gap-3 items-center hover:bg-accent/5">
                <div className="flex-1 min-w-55">
                  <div className="flex items-center gap-2">
                    <span className="font-semibold text-sm">Book {s.book_number || '-'}</span>
                    <span className={`text-[11px] px-2 py-0.5 rounded-full ${STATUS_TONE[s.status] ?? ''}`}>{s.status}</span>
                    {(x.flagged_lines ?? 0) > 0 && (
                      <span className="text-[11px] px-2 py-0.5 rounded-full bg-red-500/10 text-red-700">{x.flagged_lines} flagged</span>
                    )}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {s.business_date} · {x.line_count ?? 0} receipts · sheet {money(s.sheet_total)} · lines {money(x.lines_total)}
                  </p>
                </div>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

function NewSheet({ tenantId, onDone }: { tenantId: string; onDone: (id?: string) => void }) {
  const [f, setF] = useState({ business_date: '', book_number: '', series_start: '', series_end: '', sheet_total: '', bank_total: '', note: '' });
  const create = useMutation({
    mutationFn: () => offSystemApi.create(tenantId, {
      business_date: f.business_date,
      book_number: f.book_number.trim(),
      series_start: f.series_start ? Number(f.series_start) : undefined,
      series_end: f.series_end ? Number(f.series_end) : undefined,
      sheet_total: Number(f.sheet_total) || 0,
      bank_total: f.bank_total ? Number(f.bank_total) : undefined,
      note: f.note.trim() || undefined,
    }),
    onSuccess: (s) => onDone(s.id),
    onError: (e) => toast.error(errMsg(e, 'Could not create the sheet')),
  });
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement>) => setF({ ...f, [k]: e.target.value });
  return (
    <div className="max-w-xl space-y-3">
      <button onClick={() => onDone()} className="text-sm flex items-center gap-1 text-muted-foreground"><ArrowLeft className="h-4 w-4" /> Back</button>
      <h2 className="font-semibold">New off-system sheet</h2>
      <div className="grid sm:grid-cols-2 gap-3">
        <label className="space-y-1 text-sm">Business date<input type="date" className={input} value={f.business_date} onChange={set('business_date')} /></label>
        <label className="space-y-1 text-sm">Receipt book number<input className={input} value={f.book_number} onChange={set('book_number')} /></label>
        <label className="space-y-1 text-sm">First receipt number<input type="number" className={input} value={f.series_start} onChange={set('series_start')} /></label>
        <label className="space-y-1 text-sm">Last receipt number<input type="number" className={input} value={f.series_end} onChange={set('series_end')} /></label>
        <label className="space-y-1 text-sm">Sheet total<input type="number" className={input} value={f.sheet_total} onChange={set('sheet_total')} /></label>
        <label className="space-y-1 text-sm">Banked total (optional)<input type="number" className={input} value={f.bank_total} onChange={set('bank_total')} /></label>
      </div>
      <label className="space-y-1 text-sm block">Note<input className={input} value={f.note} onChange={set('note')} /></label>
      <button
        onClick={() => create.mutate()}
        disabled={!f.business_date || !f.book_number.trim() || create.isPending}
        className="h-9 px-4 rounded-lg bg-primary text-primary-foreground text-sm disabled:opacity-50"
      >
        Create and add receipts
      </button>
    </div>
  );
}

type Prompt = { kind: 'reject' | 'version' | 'delete'; line?: OffSystemLine } | null;

function SheetDetail({ tenantId, id, onBack }: { tenantId: string; id: string; onBack: () => void }) {
  const qc = useQueryClient();
  const { can } = usePermissions();
  const canApprove = can('pos.orders.manage');
  const fileRef = useRef<HTMLInputElement>(null);
  const { data: s, isLoading } = useQuery({
    queryKey: ['off-system-sheet', tenantId, id],
    queryFn: () => offSystemApi.get(tenantId, id),
    enabled: !!tenantId,
  });
  const [editing, setEditing] = useState<OffSystemLine | 'new' | null>(null);
  const [prompt, setPrompt] = useState<Prompt>(null);
  const [reason, setReason] = useState('');
  const [recon, setRecon] = useState<OffSystemSheet['reconciliation'] | null>(null);

  const apply = (next: OffSystemSheet) => {
    qc.setQueryData(['off-system-sheet', tenantId, id], next);
    void qc.invalidateQueries({ queryKey: ['off-system-sheets', tenantId] });
  };
  const act = useMutation({
    mutationFn: (fn: () => Promise<OffSystemSheet>) => fn(),
    onSuccess: apply,
    onError: (e) => toast.error(errMsg(e, 'That did not work')),
  });

  if (isLoading || !s) return <p className="text-sm text-muted-foreground flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" /> Loading</p>;
  const open = s.status === 'draft' || s.status === 'submitted' || s.status === 'returned';
  const latestPhoto = [...(s.photos ?? [])].sort((a, b) => b.version - a.version)[0];
  const r = recon ?? s.reconciliation;

  const runPrompt = () => {
    const why = reason.trim();
    if (why.length < 3) return;
    if (prompt?.kind === 'reject') act.mutate(() => offSystemApi.reject(tenantId, id, why));
    if (prompt?.kind === 'version') act.mutate(() => offSystemApi.requestVersion(tenantId, id, why));
    if (prompt?.kind === 'delete' && prompt.line) act.mutate(() => offSystemApi.deleteLine(tenantId, id, prompt.line!.id, why));
    setPrompt(null); setReason('');
  };

  return (
    <div className="space-y-4">
      <button onClick={onBack} className="text-sm flex items-center gap-1 text-muted-foreground"><ArrowLeft className="h-4 w-4" /> All sheets</button>
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="font-semibold">Book {s.book_number} · {s.business_date}</h2>
        <span className={`text-[11px] px-2 py-0.5 rounded-full ${STATUS_TONE[s.status] ?? ''}`}>{s.status}</span>
        <span className="text-xs text-muted-foreground">version {s.version}</span>
      </div>
      {s.reject_reason && <p className="text-sm text-red-700">{s.status === 'returned' ? 'New version requested' : 'Rejected'}: {s.reject_reason}</p>}

      <div className="flex flex-wrap gap-2">
        {latestPhoto?.url && !s.photos_deleted_at && (
          <a href={latestPhoto.url} target="_blank" rel="noreferrer" className="h-9 px-3 rounded-lg border border-border text-sm flex items-center gap-1">
            <Camera className="h-4 w-4" /> Photo v{latestPhoto.version}
          </a>
        )}
        {s.photos_deleted_at && <span className="text-xs text-muted-foreground self-center">Photos deleted after approval</span>}
        {open && (
          <>
            <input
              ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp,application/pdf" capture="environment" className="hidden"
              onChange={(e) => { const file = e.target.files?.[0]; if (file) act.mutate(() => offSystemApi.uploadPhoto(tenantId, id, file)); e.target.value = ''; }}
            />
            <button onClick={() => fileRef.current?.click()} className="h-9 px-3 rounded-lg border border-border text-sm flex items-center gap-1">
              <Upload className="h-4 w-4" /> {s.photos?.length ? 'Upload new version' : 'Upload photo'}
            </button>
            <button onClick={() => setEditing('new')} className="h-9 px-3 rounded-lg border border-border text-sm flex items-center gap-1">
              <Plus className="h-4 w-4" /> Add receipt
            </button>
            <button
              onClick={async () => { try { setRecon((await offSystemApi.reconcile(tenantId, id)).reconciliation); } catch (e) { toast.error(errMsg(e, 'Could not reconcile')); } }}
              className="h-9 px-3 rounded-lg border border-border text-sm flex items-center gap-1"
            >
              <Scale className="h-4 w-4" /> Reconcile totals
            </button>
          </>
        )}
        {(s.status === 'draft' || s.status === 'returned') && (
          <button onClick={() => act.mutate(() => offSystemApi.submit(tenantId, id))} className="h-9 px-3 rounded-lg bg-primary text-primary-foreground text-sm flex items-center gap-1">
            <Send className="h-4 w-4" /> Submit for approval
          </button>
        )}
        {canApprove && s.status === 'submitted' && (
          <>
            <button
              onClick={() => act.mutate(() => offSystemApi.approve(tenantId, id))}
              disabled={act.isPending || (r ? !r.ready_to_approve : false)}
              title={r && !r.ready_to_approve ? 'Fix the flagged lines and balance the totals first' : undefined}
              className="h-9 px-3 rounded-lg bg-emerald-600 text-white text-sm flex items-center gap-1 disabled:opacity-50"
            >
              {act.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />} Approve and post
            </button>
            <button onClick={() => setPrompt({ kind: 'version' })} className="h-9 px-3 rounded-lg border border-border text-sm">Request new version</button>
            <button onClick={() => setPrompt({ kind: 'reject' })} className="h-9 px-3 rounded-lg border border-red-300 text-red-700 text-sm flex items-center gap-1">
              <X className="h-4 w-4" /> Reject
            </button>
          </>
        )}
      </div>

      {r && (
        <div className={`rounded-xl p-3 text-sm grid sm:grid-cols-4 gap-2 ${r.balanced ? 'bg-emerald-500/10' : 'bg-amber-500/10'}`}>
          <div>Sheet total <b>{money(r.sheet_total)}</b></div>
          <div>Lines total <b>{money(r.lines_total)}</b> (diff {money(r.sheet_vs_lines)})</div>
          <div>Banked <b>{money(r.bank_total)}</b>{r.lines_vs_bank != null ? ` (diff ${money(r.lines_vs_bank)})` : ''}</div>
          <div>{r.blocking_flags} blocking, {r.warning_flags} warnings</div>
        </div>
      )}

      <div className="rounded-xl border border-border overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-accent/10 text-xs text-muted-foreground">
            <tr><th className="p-2 text-left">Receipt</th><th className="p-2 text-left">Customer</th><th className="p-2 text-right">Amount</th><th className="p-2 text-left">Paid by</th><th className="p-2 text-left">Checks</th><th className="p-2" /></tr>
          </thead>
          <tbody className="divide-y divide-border">
            {(s.lines ?? []).map((l) => (
              <tr key={l.id}>
                <td className="p-2">{l.receipt_number}{l.posted_order_number ? <div className="text-[11px] text-emerald-700">Sale {l.posted_order_number}</div> : null}</td>
                <td className="p-2">{l.customer_name || '-'}{l.customer_phone ? <div className="text-[11px] text-muted-foreground">{l.customer_phone}</div> : null}</td>
                <td className="p-2 text-right">{money(l.amount)}</td>
                <td className="p-2">{l.payment_method}{l.payment_reference ? ` ${l.payment_reference}` : ''}</td>
                <td className="p-2">
                  {(l.flags ?? []).map((f) => (
                    <span key={f} className={`inline-flex items-center gap-1 text-[11px] mr-1 mb-1 px-2 py-0.5 rounded-full ${f === 'no_items' ? 'bg-amber-500/10 text-amber-700' : 'bg-red-500/10 text-red-700'}`}>
                      <AlertTriangle className="h-3 w-3" /> {OFF_SYSTEM_FLAG_LABELS[f] ?? f}
                    </span>
                  ))}
                </td>
                <td className="p-2 whitespace-nowrap">
                  {open && (
                    <>
                      <button onClick={() => setEditing(l)} className="p-1" aria-label="Fix line"><Pencil className="h-4 w-4" /></button>
                      <button onClick={() => setPrompt({ kind: 'delete', line: l })} className="p-1 text-red-600" aria-label="Remove line"><Trash2 className="h-4 w-4" /></button>
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {editing && (
        <LineEditor
          line={editing === 'new' ? null : editing}
          needsReason={editing !== 'new' && s.status !== 'draft'}
          onClose={() => setEditing(null)}
          onSave={(input) => {
            const ed = editing;
            setEditing(null);
            act.mutate(() => (ed === 'new' ? offSystemApi.addLine(tenantId, id, input) : offSystemApi.fixLine(tenantId, id, ed.id, input)));
          }}
        />
      )}

      {prompt && (
        <div className="fixed inset-0 z-50 flex items-center justify-center">
          <div className="fixed inset-0 bg-black/50" onClick={() => setPrompt(null)} />
          <div className="relative z-51 w-full max-w-sm mx-4 bg-card border border-border rounded-2xl p-5 space-y-3">
            <h3 className="font-semibold text-sm">
              {prompt.kind === 'reject' ? 'Reject this sheet' : prompt.kind === 'version' ? 'Ask for a new photo version' : `Remove receipt ${prompt.line?.receipt_number}`}
            </h3>
            <textarea value={reason} onChange={(e) => setReason(e.target.value.slice(0, 300))} rows={3} placeholder="Reason" className={input} />
            <div className="flex justify-end gap-2">
              <button onClick={() => setPrompt(null)} className="h-9 px-3 rounded-lg border border-border text-sm">Back</button>
              <button onClick={runPrompt} disabled={reason.trim().length < 3} className="h-9 px-3 rounded-lg bg-primary text-primary-foreground text-sm disabled:opacity-50">Confirm</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function LineEditor({ line, needsReason, onSave, onClose }: {
  line: OffSystemLine | null; needsReason: boolean; onSave: (l: OffSystemLineInput) => void; onClose: () => void;
}) {
  const [f, setF] = useState({
    receipt_number: line?.receipt_number ?? '',
    customer_name: line?.customer_name ?? '',
    customer_phone: line?.customer_phone ?? '',
    amount: line ? String(line.amount) : '',
    payment_method: line?.payment_method ?? 'cash',
    payment_reference: line?.payment_reference ?? '',
  });
  const [items, setItems] = useState(line?.items ?? []);
  const [reason, setReason] = useState('');
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setF({ ...f, [k]: e.target.value });
  const ok = f.receipt_number.trim() && Number(f.amount) > 0 && (!needsReason || reason.trim().length >= 3);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      <div className="fixed inset-0 bg-black/50" onClick={onClose} />
      <div className="relative z-51 w-full max-w-lg mx-4 bg-card border border-border rounded-2xl p-5 space-y-3 max-h-[90vh] overflow-y-auto">
        <h3 className="font-semibold text-sm">{line ? `Fix receipt ${line.receipt_number}` : 'Add receipt'}</h3>
        <div className="grid sm:grid-cols-2 gap-2">
          <label className="text-sm space-y-1">Receipt number<input className={input} value={f.receipt_number} onChange={set('receipt_number')} /></label>
          <label className="text-sm space-y-1">Amount<input type="number" className={input} value={f.amount} onChange={set('amount')} /></label>
          <label className="text-sm space-y-1">Customer<input className={input} value={f.customer_name} onChange={set('customer_name')} /></label>
          <label className="text-sm space-y-1">Phone<input className={input} value={f.customer_phone} onChange={set('customer_phone')} /></label>
          <label className="text-sm space-y-1">Paid by
            <select className={input} value={f.payment_method} onChange={set('payment_method')}>
              <option value="cash">Cash</option>
              <option value="mpesa">M-Pesa</option>
              <option value="card">Card</option>
              <option value="bank_transfer">Bank transfer</option>
              <option value="on_account">On account</option>
            </select>
          </label>
          <label className="text-sm space-y-1">Payment reference<input className={input} value={f.payment_reference} onChange={set('payment_reference')} /></label>
        </div>
        <div className="space-y-2">
          <p className="text-xs text-muted-foreground">Items (optional; without items the sale posts revenue but moves no stock)</p>
          {items.map((it, i) => (
            <div key={i} className="grid grid-cols-[1fr_1.6fr_0.6fr_0.8fr_auto] gap-1">
              <input className={input} placeholder="SKU" value={it.sku ?? ''} onChange={(e) => setItems(items.map((x, j) => (j === i ? { ...x, sku: e.target.value } : x)))} />
              <input className={input} placeholder="Name" value={it.name} onChange={(e) => setItems(items.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} />
              <input type="number" className={input} placeholder="Qty" value={it.quantity} onChange={(e) => setItems(items.map((x, j) => (j === i ? { ...x, quantity: Number(e.target.value) || 0 } : x)))} />
              <input type="number" className={input} placeholder="Price" value={it.unit_price} onChange={(e) => setItems(items.map((x, j) => (j === i ? { ...x, unit_price: Number(e.target.value) || 0 } : x)))} />
              <button onClick={() => setItems(items.filter((_, j) => j !== i))} className="text-red-600" aria-label="Remove item"><Trash2 className="h-4 w-4" /></button>
            </div>
          ))}
          <button onClick={() => setItems([...items, { sku: '', name: '', quantity: 1, unit_price: 0 }])} className="text-sm flex items-center gap-1"><Plus className="h-4 w-4" /> Item</button>
        </div>
        {needsReason && (
          <label className="text-sm space-y-1 block">Reason for the change (kept in the audit log)
            <input className={input} value={reason} onChange={(e) => setReason(e.target.value.slice(0, 300))} />
          </label>
        )}
        <div className="flex justify-end gap-2">
          <button onClick={onClose} className="h-9 px-3 rounded-lg border border-border text-sm">Cancel</button>
          <button
            disabled={!ok}
            onClick={() => onSave({
              receipt_number: f.receipt_number.trim(), customer_name: f.customer_name.trim(), customer_phone: f.customer_phone.trim(),
              amount: Number(f.amount), payment_method: f.payment_method, payment_reference: f.payment_reference.trim(),
              items: items.filter((x) => x.name.trim() || x.sku?.trim()), ...(needsReason ? { reason: reason.trim() } : {}),
            })}
            className="h-9 px-3 rounded-lg bg-primary text-primary-foreground text-sm disabled:opacity-50"
          >
            Save
          </button>
        </div>
      </div>
    </div>
  );
}
