'use client';

import { useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Loader2, Minus, Plus, Repeat, Trash2, X } from 'lucide-react';
import { v4 as uuidv4 } from 'uuid';
import { useDebouncedValue } from '@bengo-hub/shared-ui-lib/search';
import { ApprovalDialog, type ApprovalResult } from '@/components/pos/approval-dialog';
import { CatalogItemSearch } from '@/components/pos/catalog-item-search';
import { ModifierModal } from '@/components/pos/modifier-modal';
import type { MenuItem } from '@/components/pos/terminal/terminal-context';
import { VariantPickerModal } from '@/components/pos/terminal/parts/variant-picker-modal';
import { useChangeItems, usePreviewItemsChange } from '@/hooks/useOnlineOrders';
import type { CatalogItem } from '@/hooks/usePOS';
import { usePermissions, P } from '@/hooks/usePermissions';
import {
  activeQuantity, isDeliveryOrder, isOrderPaid, openBalance,
  type ItemsChange, type ItemsChangeResult, type PickupOrder,
} from '@/lib/api/online-orders';
import { apiErrorMessage } from '@/lib/api/error-message';
import { isIdempotencyInFlight, isNetworkShapedError } from '@/lib/connectivity';
import { selectedModifierDetails, type SelectedModifierDetail } from '@/lib/pos/modifiers';
import { catalogVariants, variantLineItem } from '@/lib/pos/variants';
import { cn, formatCurrency } from '@/lib/utils';

interface AddedItem {
  key: string;
  sku: string;
  name: string;
  quantity: number;
  modifiers: SelectedModifierDetail[];
}

const REASONS = ['An item ran out', 'Customer changed their mind', 'Customer ordered the wrong item', 'We cannot make it today'];

/** Services are booked, not swapped; ordering refuses them on a change. */
const isService = (c: CatalogItem) => c.item_type === 'SERVICE';

/** The parts of a catalog item the variant and modifier pickers need. */
const asMenuItem = (c: CatalogItem): MenuItem => {
  const raw = c as CatalogItem & { has_variants?: boolean; variants?: unknown; modifier_groups?: MenuItem['modifierGroups'] };
  return {
    id: c.id, name: c.name, sku: c.sku, price: c.price ?? 0, category: c.category,
    hasVariants: raw.has_variants, variants: catalogVariants(raw.variants), modifierGroups: raw.modifier_groups,
  };
};

const stepper = 'flex h-9 w-9 items-center justify-center rounded-lg border border-border hover:bg-accent disabled:opacity-40';

function Stepper({ value, max, min = 0, label, onChange }: { value: number; max?: number; min?: number; label: string; onChange: (n: number) => void }) {
  return (
    <div className="flex shrink-0 items-center gap-2">
      <button type="button" className={stepper} disabled={value <= min} aria-label={`Fewer ${label}`} onClick={() => onChange(value - 1)}>
        <Minus className="h-4 w-4" />
      </button>
      <span className="w-6 text-center text-sm font-bold tabular-nums">{value}</span>
      <button type="button" className={stepper} disabled={max !== undefined && value >= max} aria-label={`More ${label}`} onClick={() => onChange(value + 1)}>
        <Plus className="h-4 w-4" />
      </button>
    </div>
  );
}

/** What the cashier tells the customer about the money, before confirming. */
function moneyText(preview: ItemsChangeResult, paid: boolean, delivery: boolean, currency: string): string {
  const { kind, amount = 0 } = preview.change.settlement;
  const where = delivery ? 'The rider collects it at the door' : 'Collect it before handing the order over';
  switch (kind) {
    case 'refund':
    case 'store_credit':
      return `The customer gets ${formatCurrency(amount, currency)} back.`;
    case 'collect':
      return paid
        ? `The customer pays ${formatCurrency(amount, currency)} more. ${where}, or they pay it on their order page.`
        : `The customer now pays ${formatCurrency(amount, currency)} in total. ${where}.`;
    default:
      return 'The total stays the same. Nothing to pay or give back.';
  }
}

function announce(result: ItemsChangeResult, order: PickupOrder, currency: string) {
  const { kind, amount = 0, status } = result.change.settlement;
  const sum = formatCurrency(amount, currency);
  if (kind === 'refund' && status === 'failed') {
    toast.warning(`${order.order_number} changed, but the ${sum} refund was not sent. Tell a manager to send it again from Refunds.`, { duration: 12_000 });
  } else if (kind === 'refund') {
    toast.success(status === 'refunded'
      ? `${order.order_number} changed. ${sum} refunded.`
      : `${order.order_number} changed. The ${sum} refund is waiting to be paid out.`, { duration: 8_000 });
  } else if (kind === 'store_credit' && status === 'failed') {
    toast.warning(`${order.order_number} changed, but the ${sum} store credit was not added. Tell a manager.`, { duration: 12_000 });
  } else if (kind === 'store_credit') {
    toast.success(`${order.order_number} changed. ${sum} added as store credit.`, { duration: 8_000 });
  } else if (result.amount_due > 0) {
    toast.success(`${order.order_number} changed. ${formatCurrency(result.amount_due, currency)} still to collect.`, { duration: 8_000 });
  } else {
    toast.success(`${order.order_number} changed.`);
  }
}

/**
 * ChangeItemsDialog swaps, drops or adds items on an online order after the customer calls. The
 * new total and what happens to the money are shown before anything is saved: a paid order that
 * gets cheaper is refunded or credited, a dearer one leaves a balance to collect. The kitchen gets
 * the change at once. Taking an item off needs a manager, the same as voiding a line.
 */
export function ChangeItemsDialog({ order, currency, onClose }: { order: PickupOrder; currency: string; onClose: () => void }) {
  const { can } = usePermissions();
  const lines = (order.edges?.lines ?? []).filter((l) => activeQuantity(l) > 0);
  const [removed, setRemoved] = useState<Record<string, number>>({});
  const [added, setAdded] = useState<AddedItem[]>([]);
  const [choosing, setChoosing] = useState<{ item: MenuItem; step: 'variant' | 'modifiers' } | null>(null);
  const [settlement, setSettlement] = useState<'refund' | 'store_credit'>('refund');
  const [reason, setReason] = useState('');
  const [askApproval, setAskApproval] = useState(false);

  const change = useMemo<ItemsChange>(() => ({
    remove: Object.entries(removed).filter(([, quantity]) => quantity > 0).map(([line_id, quantity]) => ({ line_id, quantity })),
    add: added.map(({ sku, name, quantity, modifiers }) => ({ sku, name, quantity, modifiers })),
  }), [removed, added]);
  const asked = useDebouncedValue(change);
  const preview = usePreviewItemsChange(order.id, asked);
  const save = useChangeItems(order.id);
  // One key per version of the change: sending it again after a lost answer never changes twice.
  const attempt = useRef<{ of: string; key: string; approval?: ApprovalResult }>({ of: '', key: '' });

  const empty = change.remove.length + change.add.length === 0;
  const settled = !empty && asked === change && !preview.isFetching && !preview.isError;
  const result = empty || preview.isError ? undefined : preview.data;
  const givesBack = result?.change.settlement.kind === 'refund';
  const paid = isOrderPaid(order) || openBalance(order) > 0;

  const add = (item: MenuItem, quantity: number, modifiers: SelectedModifierDetail[] = []) => {
    setChoosing(null);
    setAdded((prev) => [...prev, { key: uuidv4(), sku: item.sku, name: item.name, quantity, modifiers }]);
  };
  const pick = (item: MenuItem, quantity = 1) => {
    if (item.hasVariants || item.variants?.length) setChoosing({ item, step: 'variant' });
    else if (item.modifierGroups?.length) setChoosing({ item, step: 'modifiers' });
    else add(item, quantity);
  };

  const submit = async (approval?: ApprovalResult) => {
    if (!result) return;
    const confirm = {
      reason: reason.trim(),
      expected_total: result.grand_total,
      ...(givesBack ? { settlement } : {}),
    };
    const of = JSON.stringify([change, confirm]);
    if (attempt.current.of !== of) attempt.current = { of, key: uuidv4() };
    if (approval) attempt.current.approval = approval;
    const { key, approval: proof } = attempt.current;
    try {
      const done = await save.mutateAsync({
        change, key,
        confirm: { ...confirm, approval_token: proof?.approvalToken, void_code: proof?.code },
      });
      announce(done, order, currency);
      onClose();
    } catch (e) {
      const { status, data } = (e as { response?: { status?: number; data?: { approval_required?: boolean } } }).response ?? {};
      if (data?.approval_required) {
        setAskApproval(true);
        return;
      }
      if (isNetworkShapedError(e) || isIdempotencyInFlight(e)) {
        toast.error('No answer came back yet. Press Change order again; the change is made only once.', { duration: 10_000 });
        return;
      }
      if (status === 403) attempt.current.approval = undefined; // ask the manager again
      if (status === 409) void preview.refetch(); // the price or the order moved: show the new total
      toast.error(await apiErrorMessage(e, 'Could not change the order'), { duration: 8_000 });
    }
  };

  // A manager signed in at the till approves by confirming; a cashier asks one first.
  const confirm = () => {
    if (change.remove.length > 0 && !can(P.ORDERS_VOID_SELF) && !attempt.current.approval) setAskApproval(true);
    else void submit();
  };

  return (
    <>
      <div className="fixed inset-0 z-50 flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label={`Change items of ${order.order_number}`}>
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm" onClick={onClose} />
        <div className="relative flex max-h-[90vh] w-full max-w-lg flex-col rounded-2xl border border-border bg-card shadow-xl">
          <div className="flex items-start justify-between gap-3 border-b border-border px-5 py-4">
            <div className="min-w-0">
              <h3 className="flex items-center gap-2 font-bold"><Repeat className="h-4 w-4 text-primary" /> Change items, {order.order_number}</h3>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {[order.customer_name, order.customer_phone].filter(Boolean).join(' · ')}{paid ? ' · paid online' : ''}
              </p>
            </div>
            <button type="button" onClick={onClose} aria-label="Close" className="text-muted-foreground hover:text-foreground"><X className="h-4 w-4" /></button>
          </div>

          <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-5">
            <section className="space-y-2">
              <h4 className="text-xs font-semibold uppercase text-muted-foreground">On the order</h4>
              {lines.map((l) => {
                const has = activeQuantity(l);
                const keeps = has - (removed[l.id] ?? 0);
                return (
                  <div key={l.id} className={cn('flex items-center justify-between gap-3 rounded-xl border px-3 py-2', keeps < has ? 'border-destructive/40 bg-destructive/5' : 'border-border')}>
                    <div className="min-w-0">
                      <p className={cn('truncate text-sm font-medium', keeps === 0 && 'text-muted-foreground line-through')}>{l.name}</p>
                      {keeps < has && <p className="text-xs text-destructive">{keeps === 0 ? 'Taken off' : `${has - keeps} taken off`}</p>}
                    </div>
                    <Stepper value={keeps} max={has} label={l.name} onChange={(n) => setRemoved((prev) => ({ ...prev, [l.id]: has - n }))} />
                  </div>
                );
              })}
            </section>

            <section className="space-y-2">
              <h4 className="text-xs font-semibold uppercase text-muted-foreground">Add instead</h4>
              {added.map((a) => (
                <div key={a.key} className="flex items-center justify-between gap-3 rounded-xl border border-primary/40 bg-primary/5 px-3 py-2">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium">{a.name}</p>
                    {a.modifiers.length > 0 && <p className="truncate text-xs text-muted-foreground">{a.modifiers.map((m) => m.option_name).join(', ')}</p>}
                  </div>
                  <div className="flex items-center gap-2">
                    <Stepper value={a.quantity} min={1} label={a.name} onChange={(quantity) => setAdded((prev) => prev.map((x) => (x.key === a.key ? { ...x, quantity } : x)))} />
                    <button type="button" aria-label={`Remove ${a.name}`} onClick={() => setAdded((prev) => prev.filter((x) => x.key !== a.key))} className="text-muted-foreground hover:text-destructive">
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                </div>
              ))}
              <CatalogItemSearch currency={currency} placeholder="Search an item to add…" exclude={isService} onPick={(c) => pick(asMenuItem(c))} />
            </section>

            <section className="space-y-2">
              <h4 className="text-xs font-semibold uppercase text-muted-foreground">Why</h4>
              <div className="flex flex-wrap gap-2">
                {REASONS.map((r) => (
                  <button
                    key={r} type="button" onClick={() => setReason(r)}
                    className={cn('rounded-full border px-3 py-1 text-xs font-medium transition-colors', reason === r ? 'border-primary bg-primary/10 text-primary' : 'border-border hover:bg-accent')}
                  >
                    {r}
                  </button>
                ))}
              </div>
              <input
                value={reason} onChange={(e) => setReason(e.target.value.slice(0, 200))} placeholder="Reason, saved on the order" aria-label="Reason"
                className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm"
              />
            </section>
          </div>

          <div className="space-y-3 border-t border-border p-5" aria-live="polite">
            {empty ? (
              <p className="text-sm text-muted-foreground">Take an item off or add one to see the new total.</p>
            ) : preview.isError ? (
              <p className="text-sm font-medium text-destructive">{preview.error.message}</p>
            ) : !result ? (
              <p className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Working out the new total</p>
            ) : (
              <div className={cn('space-y-2', !settled && 'opacity-50')}>
                <div className="flex items-baseline justify-between text-sm">
                  <span className="text-muted-foreground">New total</span>
                  <span>
                    <span className="mr-2 text-xs text-muted-foreground line-through">{formatCurrency(result.change.old_total, currency)}</span>
                    <span className="text-lg font-bold">{formatCurrency(result.grand_total, currency)}</span>
                  </span>
                </div>
                <p className="text-sm font-medium">{moneyText(result, paid, isDeliveryOrder(order), currency)}</p>
                {givesBack && (
                  <div className="grid grid-cols-2 gap-2">
                    {([['refund', 'Refund the money'], ['store_credit', 'Store credit']] as const).map(([value, label]) => (
                      <button
                        key={value} type="button" aria-pressed={settlement === value} onClick={() => setSettlement(value)}
                        className={cn('min-h-11 rounded-lg border-2 text-sm font-semibold transition-colors', settlement === value ? 'border-primary bg-primary text-primary-foreground' : 'border-border hover:bg-accent')}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
            <div className="flex gap-2">
              <button type="button" onClick={onClose} className="flex-1 rounded-xl border border-border py-2.5 text-sm font-semibold hover:bg-accent">Cancel</button>
              <button
                type="button" onClick={confirm} disabled={!settled || !reason.trim() || save.isPending}
                className="flex flex-1 items-center justify-center gap-2 rounded-xl bg-primary py-2.5 text-sm font-semibold text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
              >
                {save.isPending && <Loader2 className="h-4 w-4 animate-spin" />} Change order
              </button>
            </div>
          </div>
        </div>
      </div>

      {choosing?.step === 'variant' && (
        <VariantPickerModal
          open item={choosing.item} onClose={() => setChoosing(null)}
          onConfirm={(variant, quantity) => pick(variantLineItem(choosing.item, variant), quantity)}
        />
      )}
      {choosing?.step === 'modifiers' && (
        <ModifierModal
          open itemName={choosing.item.name} basePrice={choosing.item.price} modifierGroups={choosing.item.modifierGroups ?? []}
          onClose={() => setChoosing(null)}
          onConfirm={(selections, quantity) => add(choosing.item, quantity, selectedModifierDetails(choosing.item.modifierGroups, selections))}
        />
      )}
      <ApprovalDialog
        open={askApproval}
        action="order.line_remove"
        description={`A manager must approve taking items off ${order.order_number}.`}
        confirmLabel="Approve the change"
        onApproved={(approval) => { setAskApproval(false); void submit(approval); }}
        onClose={() => setAskApproval(false)}
      />
    </>
  );
}
