'use client';

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Loader2, Plus, RotateCcw, Save, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { apiClient } from '@/lib/api/client';
import { useTenantId } from '@/hooks/useTenantId';
import { TENANT_SETTING_KEYS, useTenantSetting, useTenantSettingMutations } from '@/hooks/use-tenant-settings';
import { LIMIT_ACTION_LABELS } from '@/lib/approvals/limit-approval';
import { inputClass, labelClass, Toggle } from './shared';

// Mirrors pos-api internal/modules/tenantconfig/settings.go.
interface Limits {
  max_discount_percent?: number;
  price_override?: string;
  void_max_amount?: number;
  return_max_amount?: number;
  credit_sale_max_amount?: number;
  drawer_open?: string;
}
interface CashierLimits {
  enabled: boolean;
  default: Limits;
  outlets?: Record<string, Limits>;
  terminals?: Record<string, Limits>;
}
interface Level { key: string; label: string; roles: string[] }
interface Rule { action: string; min_amount: number; levels: string[]; approvals_per_level?: number }
interface ApprovalLadder {
  levels: Level[];
  rules: Rule[];
  critical_actions: string[];
  owner_level: string;
  expiry_minutes: number;
}
interface C2BAccountRef { enabled: boolean; format: string; shortcode: string }
interface OffSystemReceipts { enabled: boolean; require_photo: boolean; tolerance: number }

const errMsg = (e: unknown, fallback: string) => (e as { normalizedMessage?: string })?.normalizedMessage ?? fallback;

/**
 * Cash control (C32, C12, C11). Each block shows the platform default until the tenant customises
 * it; Reset returns to the default. Defaults keep today's behaviour: limits and off-system
 * receipts are off, the ladder routes everything to the branch manager.
 */
export function CashControlTab() {
  return (
    <div className="space-y-8 max-w-3xl">
      <CashierLimitsCard />
      <LadderCard />
      <PaybillReferenceCard />
      <OffSystemCard />
    </div>
  );
}

function SettingShell({ title, description, customised, busy, onSave, onReset, children }: {
  title: string; description: string; customised?: boolean; busy: boolean;
  onSave: () => void; onReset: () => void; children: React.ReactNode;
}) {
  return (
    <section className="rounded-xl border border-border p-5 space-y-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="font-semibold">{title}</h3>
          <p className="text-xs text-muted-foreground mt-0.5">{description}</p>
          <p className="text-[11px] mt-1 text-muted-foreground">{customised ? 'Customised for this organisation' : 'Using the platform default'}</p>
        </div>
        <div className="flex gap-2 shrink-0">
          {customised && (
            <button onClick={onReset} disabled={busy} className="h-9 px-3 rounded-lg border border-border text-sm flex items-center gap-1 disabled:opacity-50">
              <RotateCcw className="h-4 w-4" /> Reset
            </button>
          )}
          <button onClick={onSave} disabled={busy} className="h-9 px-3 rounded-lg bg-primary text-primary-foreground text-sm flex items-center gap-1 disabled:opacity-50">
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />} Save
          </button>
        </div>
      </div>
      {children}
    </section>
  );
}

function useSettingDraft<T>(key: string) {
  const q = useTenantSetting<T>(key);
  const m = useTenantSettingMutations<T>(key);
  // Unsaved edits; until the first edit the form shows the saved (or default) value.
  const [edits, setDraft] = useState<T | null>(null);
  const draft: T | null = edits ?? ((q.data?.value as T | undefined) ?? null);
  const busy = m.save.isPending || m.reset.isPending;
  const save = () => draft && m.save.mutate(draft, {
    onSuccess: () => { setDraft(null); toast.success('Saved'); },
    onError: (e) => toast.error(errMsg(e, 'Could not save')),
  });
  const reset = () => m.reset.mutate(undefined, {
    onSuccess: () => { setDraft(null); toast.success('Back to the platform default'); },
    onError: (e) => toast.error(errMsg(e, 'Could not reset')),
  });
  return { draft, setDraft, customised: q.data?.customised, busy, save, reset, loading: q.isLoading };
}

const num = (v: string) => (v.trim() === '' ? undefined : Math.max(0, Number(v) || 0));

function LimitsEditor({ value, onChange }: { value: Limits; onChange: (v: Limits) => void }) {
  const field = (k: keyof Limits, label: string, hint: string) => (
    <label className="space-y-1">
      <span className={labelClass}>{label}</span>
      <input
        type="number" min={0} className={inputClass} placeholder="No limit"
        value={value[k] === undefined ? '' : String(value[k])}
        onChange={(e) => onChange({ ...value, [k]: num(e.target.value) })}
      />
      <span className="text-[11px] text-muted-foreground">{hint}</span>
    </label>
  );
  const gate = (k: 'price_override' | 'drawer_open', label: string) => (
    <label className="flex items-center justify-between gap-3 rounded-lg bg-accent/10 px-3 py-2">
      <span className="text-sm">{label}</span>
      <Toggle checked={value[k] === 'approval'} onChange={(on) => onChange({ ...value, [k]: on ? 'approval' : '' })} />
    </label>
  );
  return (
    <div className="grid sm:grid-cols-2 gap-3">
      {field('max_discount_percent', 'Discount ceiling (%)', 'Above this the discount needs approval')}
      {field('void_max_amount', 'Void up to', 'Voids above this amount need approval')}
      {field('return_max_amount', 'Returns up to', 'Returns above this total need approval')}
      {field('credit_sale_max_amount', 'Credit sale up to', 'Credit sales above this need approval')}
      {gate('price_override', 'Price override needs approval')}
      {gate('drawer_open', 'Opening the drawer without a sale needs approval')}
    </div>
  );
}

function CashierLimitsCard() {
  const tenantId = useTenantId() ?? '';
  const s = useSettingDraft<CashierLimits>(TENANT_SETTING_KEYS.cashierLimits);
  const { data: devices } = useQuery<{ data: Array<{ id: string; device_code: string; outlet_name?: string }> }>({
    queryKey: ['pos-devices', tenantId],
    queryFn: () => apiClient.get(`/api/v1/${tenantId}/pos/devices`),
    enabled: !!tenantId,
    staleTime: 60_000,
  });
  const [pick, setPick] = useState('');
  if (!s.draft) return <p className="text-sm text-muted-foreground">Loading cashier limits</p>;
  const d = s.draft;
  const terminals = d.terminals ?? {};
  const deviceName = (id: string) => {
    const dev = devices?.data?.find((x) => x.id === id);
    return dev ? `${dev.device_code}${dev.outlet_name ? ` (${dev.outlet_name})` : ''}` : id.slice(0, 8);
  };
  return (
    <SettingShell
      title="Cashier limits"
      description="Per-till limits for discounts, price overrides, voids, returns, credit sales and opening the drawer. Beyond a limit the till raises an approval request."
      customised={s.customised} busy={s.busy} onSave={s.save} onReset={s.reset}
    >
      <label className="flex items-center justify-between gap-3">
        <span className="text-sm font-medium">Enforce cashier limits</span>
        <Toggle checked={d.enabled} onChange={(on) => s.setDraft({ ...d, enabled: on })} />
      </label>
      <div className="space-y-2">
        <p className={labelClass}>Every till</p>
        <LimitsEditor value={d.default ?? {}} onChange={(v) => s.setDraft({ ...d, default: v })} />
      </div>
      {Object.entries(terminals).map(([id, lim]) => (
        <div key={id} className="space-y-2 rounded-lg border border-border p-3">
          <div className="flex items-center justify-between">
            <p className={labelClass}>Till {deviceName(id)}</p>
            <button
              onClick={() => { const next = { ...terminals }; delete next[id]; s.setDraft({ ...d, terminals: next }); }}
              className="text-red-600" aria-label="Remove till override"
            >
              <Trash2 className="h-4 w-4" />
            </button>
          </div>
          <LimitsEditor value={lim} onChange={(v) => s.setDraft({ ...d, terminals: { ...terminals, [id]: v } })} />
        </div>
      ))}
      <div className="flex gap-2">
        <select value={pick} onChange={(e) => setPick(e.target.value)} className={inputClass}>
          <option value="">Set limits for one till</option>
          {(devices?.data ?? []).filter((x) => !terminals[x.id]).map((x) => (
            <option key={x.id} value={x.id}>{x.device_code}{x.outlet_name ? ` (${x.outlet_name})` : ''}</option>
          ))}
        </select>
        <button
          disabled={!pick}
          onClick={() => { s.setDraft({ ...d, terminals: { ...terminals, [pick]: { ...(d.default ?? {}) } } }); setPick(''); }}
          className="h-9 px-3 rounded-lg border border-border text-sm flex items-center gap-1 disabled:opacity-50"
        >
          <Plus className="h-4 w-4" /> Add
        </button>
      </div>
    </SettingShell>
  );
}

const csv = (v: string) => v.split(',').map((x) => x.trim()).filter(Boolean);

function LadderCard() {
  const s = useSettingDraft<ApprovalLadder>(TENANT_SETTING_KEYS.approvalLadder);
  if (!s.draft) return null;
  const d = s.draft;
  const levelKeys = d.levels.map((l) => l.key);
  const setRule = (i: number, r: Rule) => s.setDraft({ ...d, rules: d.rules.map((x, j) => (j === i ? r : x)) });
  return (
    <SettingShell
      title="Approval ladder"
      description="Who approves what. Each rule routes an action at or above an amount through levels in order; critical actions end with the owner."
      customised={s.customised} busy={s.busy} onSave={s.save} onReset={s.reset}
    >
      <div className="space-y-2">
        <p className={labelClass}>Levels</p>
        {d.levels.map((l, i) => (
          <div key={l.key} className="grid sm:grid-cols-[1fr_2fr] gap-2">
            <input className={inputClass} value={l.label} onChange={(e) => s.setDraft({ ...d, levels: d.levels.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)) })} />
            <input
              className={inputClass} value={l.roles.join(', ')} placeholder="Roles, comma separated"
              onChange={(e) => s.setDraft({ ...d, levels: d.levels.map((x, j) => (j === i ? { ...x, roles: csv(e.target.value) } : x)) })}
            />
          </div>
        ))}
      </div>
      <div className="space-y-2">
        <p className={labelClass}>Rules</p>
        {d.rules.map((r, i) => (
          <div key={i} className="grid sm:grid-cols-[1.2fr_0.8fr_1.6fr_0.6fr_auto] gap-2 items-center">
            <select className={inputClass} value={r.action} onChange={(e) => setRule(i, { ...r, action: e.target.value })}>
              <option value="*">Any action</option>
              {Object.entries(LIMIT_ACTION_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
            <input type="number" min={0} className={inputClass} value={r.min_amount} title="From amount"
              onChange={(e) => setRule(i, { ...r, min_amount: Math.max(0, Number(e.target.value) || 0) })} />
            <input className={inputClass} value={r.levels.join(', ')} title={`Levels: ${levelKeys.join(', ')}`}
              onChange={(e) => setRule(i, { ...r, levels: csv(e.target.value) })} />
            <input type="number" min={1} max={5} className={inputClass} value={r.approvals_per_level ?? 1} title="Approvers per level"
              onChange={(e) => setRule(i, { ...r, approvals_per_level: Math.min(5, Math.max(1, Number(e.target.value) || 1)) })} />
            <button onClick={() => s.setDraft({ ...d, rules: d.rules.filter((_, j) => j !== i) })} className="text-red-600" aria-label="Remove rule">
              <Trash2 className="h-4 w-4" />
            </button>
          </div>
        ))}
        <p className="text-[11px] text-muted-foreground">Level keys: {levelKeys.join(', ')}. The matching rule with the highest amount applies; an action&apos;s own rule beats &ldquo;Any action&rdquo; at the same amount.</p>
        <button
          onClick={() => s.setDraft({ ...d, rules: [...d.rules, { action: '*', min_amount: 0, levels: [levelKeys[0] ?? 'branch_manager'], approvals_per_level: 1 }] })}
          className="h-9 px-3 rounded-lg border border-border text-sm flex items-center gap-1"
        >
          <Plus className="h-4 w-4" /> Add rule
        </button>
      </div>
      <label className="block space-y-1">
        <span className={labelClass}>Requests expire after (minutes)</span>
        <input type="number" min={5} className={inputClass} value={d.expiry_minutes}
          onChange={(e) => s.setDraft({ ...d, expiry_minutes: Math.max(5, Number(e.target.value) || 240) })} />
      </label>
    </SettingShell>
  );
}

function PaybillReferenceCard() {
  const s = useSettingDraft<C2BAccountRef>(TENANT_SETTING_KEYS.c2bAccountReference);
  if (!s.draft) return null;
  const d = s.draft;
  return (
    <SettingShell
      title="Paybill account reference"
      description="Customers pay a credit sale to your paybill with this account reference; the payment settles that sale automatically."
      customised={s.customised} busy={s.busy} onSave={s.save} onReset={s.reset}
    >
      <label className="flex items-center justify-between gap-3">
        <span className="text-sm font-medium">Settle credit sales from paybill payments</span>
        <Toggle checked={d.enabled} onChange={(on) => s.setDraft({ ...d, enabled: on })} />
      </label>
      <label className="block space-y-1">
        <span className={labelClass}>Reference format</span>
        <input className={inputClass} value={d.format} onChange={(e) => s.setDraft({ ...d, format: e.target.value })} />
        <span className="text-[11px] text-muted-foreground">Must contain {'{order_number}'}; {'{outlet_code}'} is optional. At most 20 characters once filled in.</span>
      </label>
      <label className="block space-y-1">
        <span className={labelClass}>Paybill number (optional)</span>
        <input className={inputClass} value={d.shortcode} placeholder="Any of your paybills" onChange={(e) => s.setDraft({ ...d, shortcode: e.target.value.replace(/\D/g, '') })} />
      </label>
    </SettingShell>
  );
}

function OffSystemCard() {
  const s = useSettingDraft<OffSystemReceipts>(TENANT_SETTING_KEYS.offSystemReceipts);
  if (!s.draft) return null;
  const d = s.draft;
  return (
    <SettingShell
      title="Off-system receipts"
      description="Capture sales written in a receipt book while the till was down: photo, lines, approval, then posting on the sheet's business date."
      customised={s.customised} busy={s.busy} onSave={s.save} onReset={s.reset}
    >
      <label className="flex items-center justify-between gap-3">
        <span className="text-sm font-medium">Use off-system receipt sheets</span>
        <Toggle checked={d.enabled} onChange={(on) => s.setDraft({ ...d, enabled: on })} />
      </label>
      <label className="flex items-center justify-between gap-3">
        <span className="text-sm">A photo of the sheet is required</span>
        <Toggle checked={d.require_photo} onChange={(on) => s.setDraft({ ...d, require_photo: on })} />
      </label>
      <label className="block space-y-1">
        <span className={labelClass}>Reconcile tolerance</span>
        <input type="number" min={0} step="0.5" className={inputClass} value={d.tolerance}
          onChange={(e) => s.setDraft({ ...d, tolerance: Math.max(0, Number(e.target.value) || 0) })} />
      </label>
    </SettingShell>
  );
}
