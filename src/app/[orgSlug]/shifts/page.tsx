'use client';

import Link from 'next/link';
import { useParams, useSearchParams } from 'next/navigation';
import { ModuleGate } from '@/components/auth/module-gate';
import { ModuleUnavailablePage } from '@/components/auth/module-unavailable';
import { useEffect, useMemo, useState } from 'react';
import { Card, CardContent } from '@/components/ui/base';
import { Button } from '@/components/ui/button';
import {
  AlertTriangle, Banknote, BarChart3, Building2, CalendarDays, CalendarOff, Clock,
  CreditCard, DollarSign, History, Loader2, LogIn, LogOut,
  RefreshCw, RotateCcw, ShoppingCart, TrendingDown, Users,
} from 'lucide-react';
import {
  useCurrentShift, useOpenShift, useCloseShift,
  useSessionSummary, useShiftHistory,
} from '@/hooks/useShifts';
import { useModuleAccess } from '@/hooks/use-module-access';
import { usePermissions, P } from '@/hooks/usePermissions';
import { usePOSSettings } from '@/hooks/usePOSSettings';
import { formatCurrency } from '@/lib/utils';
import { DateRangePicker } from '@/components/ui/date-range-picker';
import { ShiftCloseDialog } from '@/components/pos/shift-close-dialog';
import { ShiftPlannerPanel } from '@/components/pos/shift-planner-panel';
import { LeaveApprovalPanel } from '@/components/pos/leave-approval-panel';
import { ShiftRotationPanel } from '@/components/pos/shift-rotation-panel';
import { TeamOnShiftPanel } from '@/components/pos/team-on-shift-panel';
import { toast } from 'sonner';
import { apiErrorMessage } from '@/lib/api/error-message';
import type { ShiftClosePayload, ShiftHistoryRow } from '@/lib/api/shifts';
import { instructionFrom, type DepositInstruction } from '@/lib/api/cash-control';
import { DepositInstructionCard } from '@/components/pos/deposit-instruction-card';
import { getActiveTimeZone } from '@/lib/user-timezone';

type Tab = 'current' | 'team' | 'history' | 'planner' | 'leave' | 'rotations';

// ── Helpers ──────────────────────────────────────────────────────────────────

// Period filter for shift history. Ranges are computed in the browser's local time (the
// till's wall clock) and sent as YYYY-MM-DD; pos-api interprets them in the tenant timezone.
type ShiftPeriod = 'all' | 'today' | 'week' | 'month' | 'custom';

const ymdLocal = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

function shiftPeriodRange(
  period: ShiftPeriod,
  customFrom: string,
  customTo: string,
): { from?: string; to?: string } {
  const now = new Date();
  const today = ymdLocal(now);
  switch (period) {
    case 'today':
      return { from: today, to: today };
    case 'week': {
      const d = new Date(now);
      const dow = (d.getDay() + 6) % 7; // 0 = Monday
      d.setDate(now.getDate() - dow);
      return { from: ymdLocal(d), to: today };
    }
    case 'month':
      return { from: ymdLocal(new Date(now.getFullYear(), now.getMonth(), 1)), to: today };
    case 'custom':
      return { from: customFrom || undefined, to: customTo || undefined };
    case 'all':
    default:
      return {};
  }
}

function formatDuration(start: string, end?: string): string {
  const from = new Date(start).getTime();
  const to = end ? new Date(end).getTime() : Date.now();
  const s = Math.floor((to - from) / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `${h}h ${m}m`;
}

function ElapsedTimer({ since }: { since: string }) {
  const [elapsed, setElapsed] = useState('');
  useEffect(() => {
    function tick() {
      const s = Math.floor((Date.now() - new Date(since).getTime()) / 1000);
      const h = Math.floor(s / 3600).toString().padStart(2, '0');
      const m = Math.floor((s % 3600) / 60).toString().padStart(2, '0');
      const sec = (s % 60).toString().padStart(2, '0');
      setElapsed(`${h}:${m}:${sec}`);
    }
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [since]);
  return <span className="font-mono text-3xl font-bold text-primary tabular-nums">{elapsed}</span>;
}

function VarianceBadge({ variance, currency = 'KES' }: { variance: number; currency?: string }) {
  const abs = Math.abs(variance);
  const label = `${variance >= 0 ? '+' : ''}${formatCurrency(variance, currency)}`;
  if (abs === 0) return <span className="text-xs text-green-600 font-semibold">{label}</span>;
  if (abs <= 200) return (
    <span className="inline-flex items-center gap-1 text-xs text-amber-600 font-semibold">
      <AlertTriangle className="h-3 w-3" />{label}
    </span>
  );
  return (
    <span className="inline-flex items-center gap-1 text-xs text-red-600 font-semibold">
      <AlertTriangle className="h-3 w-3" />{label}
    </span>
  );
}

// ── History table ─────────────────────────────────────────────────────────────

function HistoryTable({ rows, currency = 'KES' }: { rows: ShiftHistoryRow[]; currency?: string }) {
  if (rows.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center py-20 text-center">
        <History className="h-10 w-10 text-muted-foreground/40 mb-3" />
        <p className="text-sm font-medium text-muted-foreground">No shift history yet</p>
        <p className="text-xs text-muted-foreground mt-1">Closed shifts will appear here</p>
      </div>
    );
  }
  return (
    <div className="space-y-3">
      {rows.map((row) => (
        <Card key={row.id}>
          <CardContent className="p-4">
            <div className="flex items-start justify-between gap-3 flex-wrap">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 flex-wrap">
                  <p className="text-sm font-semibold">
                    {new Date(row.opened_at).toLocaleDateString('en-KE', {
                      weekday: 'short', day: 'numeric', month: 'short', timeZone: getActiveTimeZone(),
                    })}
                  </p>
                  <span className="text-xs text-muted-foreground">
                    {new Date(row.opened_at).toLocaleTimeString('en-KE', { hour: '2-digit', minute: '2-digit', timeZone: getActiveTimeZone() })}
                    {row.closed_at && ` → ${new Date(row.closed_at).toLocaleTimeString('en-KE', { hour: '2-digit', minute: '2-digit', timeZone: getActiveTimeZone() })}`}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    · {formatDuration(row.opened_at, row.closed_at ?? undefined)}
                  </span>
                  {row.auto_closed && (
                    <span className="inline-flex items-center gap-1 text-[10px] font-semibold px-2 py-0.5 rounded-full bg-amber-100 text-amber-700">
                      <Clock className="h-3 w-3" />
                      Auto-closed
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-4 mt-2 flex-wrap">
                  <span className="text-xs text-muted-foreground">
                    <span className="font-semibold text-foreground">{row.order_count}</span> orders
                  </span>
                  <span className="text-xs text-muted-foreground">
                    Revenue:{' '}
                    <span className="font-semibold text-foreground">
                      {formatCurrency(row.total_revenue, currency)}
                    </span>
                  </span>
                  {row.closing_float !== undefined && (
                    <span className="text-xs text-muted-foreground">
                      Cash in:{' '}
                      <span className="font-semibold text-foreground">
                        {formatCurrency(row.closing_float, currency)}
                      </span>
                    </span>
                  )}
                  {row.variance !== undefined && <VarianceBadge variance={row.variance} currency={currency} />}
                </div>
                {row.notes && (
                  <p className="text-xs text-muted-foreground mt-1.5 italic">"{row.notes}"</p>
                )}
              </div>
              <span className={`text-[10px] font-semibold px-2 py-0.5 rounded-full shrink-0 ${
                row.status === 'open'
                  ? 'bg-green-100 text-green-700'
                  : 'bg-muted text-muted-foreground'
              }`}>
                {row.status === 'open' ? 'Open' : 'Closed'}
              </span>
            </div>
          </CardContent>
        </Card>
      ))}
    </div>
  );
}

// ── Main page ─────────────────────────────────────────────────────────────────

function ShiftsPage() {
  const [tab, setTab] = useState<Tab>('current');
  const [openingFloat, setOpeningFloat] = useState('');
  const [closeDialogOpen, setCloseDialogOpen] = useState(false);
  const [depositInstruction, setDepositInstruction] = useState<DepositInstruction | null>(null);

  const { can } = usePermissions();
  const handlesCash = can(P.PAYMENTS_VIEW);
  const canManageShifts = can(P.SESSIONS_MANAGE);
  const { data: posSettings } = usePOSSettings();
  const currency = (posSettings as any)?.currency ?? 'KES';

  // Deep-link support (e.g. the dashboard's "Active Staff" card → /shifts?tab=team). Only
  // honored once we know whether this user can actually see the requested tab — a non-manager
  // hitting ?tab=team (or any manager-only tab) silently lands on "My Shift" instead.
  const searchParams = useSearchParams();
  useEffect(() => {
    const requested = searchParams.get('tab') as Tab | null;
    if (!requested) return;
    const managerOnly: Tab[] = ['team', 'planner', 'leave', 'rotations'];
    if (managerOnly.includes(requested) && !canManageShifts) return;
    if ((['current', 'team', 'history', 'planner', 'leave', 'rotations'] as Tab[]).includes(requested)) {
      setTab(requested);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams, canManageShifts]);

  const { data: session, isLoading } = useCurrentShift();
  const openShift = useOpenShift();
  const closeShift = useCloseShift();
  const isOpen = session?.session_status === 'open';
  const { data: summary, refetch: refetchSummary } = useSessionSummary(isOpen);

  // History filters + pagination (default: all time, page 1).
  const HISTORY_PAGE_SIZE = 15;
  const [historyPeriod, setHistoryPeriod] = useState<ShiftPeriod>('all');
  const [historyStatus, setHistoryStatus] = useState<'all' | 'open' | 'closed'>('all');
  const [historyCustomFrom, setHistoryCustomFrom] = useState('');
  const [historyCustomTo, setHistoryCustomTo] = useState('');
  const [historyPage, setHistoryPage] = useState(1);
  const historyRange = useMemo(
    () => shiftPeriodRange(historyPeriod, historyCustomFrom, historyCustomTo),
    [historyPeriod, historyCustomFrom, historyCustomTo],
  );
  const { data: historyData, isLoading: historyLoading, isFetching: historyFetching } = useShiftHistory({
    from: historyRange.from,
    to: historyRange.to,
    status: historyStatus === 'all' ? undefined : historyStatus,
    page: historyPage,
    limit: HISTORY_PAGE_SIZE,
  });

  const busy = openShift.isPending || closeShift.isPending;
  const historyRows = useMemo(() => historyData?.data ?? [], [historyData]);
  const historyTotal = historyData?.total ?? historyRows.length;
  const historyTotalPages = Math.max(1, Math.ceil(historyTotal / HISTORY_PAGE_SIZE));
  const resetHistoryPage = () => setHistoryPage(1);

  async function handleOpen() {
    try {
      const floatAmt = handlesCash ? (parseFloat(openingFloat) || 0) : 0;
      await openShift.mutateAsync(floatAmt);
      toast.success('Shift opened');
      setOpeningFloat('');
    } catch (e) {
      toast.error(await apiErrorMessage(e, 'Failed to open shift'));
    }
  }

  async function handleClose(payload: ShiftClosePayload) {
    try {
      const res = await closeShift.mutateAsync(payload);
      toast.success('Shift closed successfully');
      setCloseDialogOpen(false);
      // Close-of-day deposit instruction (C10), shown only when treasury gave one.
      setDepositInstruction(instructionFrom(res));
    } catch (e) {
      toast.error(await apiErrorMessage(e, 'Failed to close shift'));
    }
  }

  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-64">
        <Loader2 className="h-8 w-8 animate-spin text-primary" />
      </div>
    );
  }

  const tabs: { id: Tab; label: string; icon: React.ElementType }[] = [
    { id: 'current', label: 'My Shift', icon: Clock },
    ...(canManageShifts ? [{ id: 'team' as Tab, label: 'Team', icon: Users }] : []),
    { id: 'history', label: 'History', icon: History },
    ...(canManageShifts ? [
      { id: 'planner' as Tab, label: 'Planner', icon: CalendarDays },
      { id: 'leave' as Tab, label: 'Leave', icon: CalendarOff },
      { id: 'rotations' as Tab, label: 'Rotations', icon: RotateCcw },
    ] : []),
  ];

  return (
    <div className="p-4 sm:p-6 space-y-5">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold">
            {tab === 'planner' ? 'Shift Planner'
              : tab === 'team' ? 'Team'
              : tab === 'history' ? 'Shift History'
              : tab === 'leave' ? 'Leave Requests'
              : tab === 'rotations' ? 'Shift Rotations'
              : 'My Shift'}
          </h1>
          <p className="text-sm text-muted-foreground mt-0.5">
            {tab === 'planner' ? 'Manage team weekly schedules'
              : tab === 'team' ? 'See who is currently on shift and who has clocked out today'
              : tab === 'leave' ? 'Review and approve leave requests'
              : tab === 'rotations' ? 'Manage recurring shift rotation patterns'
              : isOpen ? 'Your shift is currently active'
              : 'No active shift'}
          </p>
        </div>
        {tab === 'current' && isOpen && (
          <button
            onClick={() => refetchSummary()}
            className="p-2 rounded-xl hover:bg-muted transition-colors text-muted-foreground"
            title="Refresh"
          >
            <RefreshCw className="h-4 w-4" />
          </button>
        )}
      </div>

      {/* Tabs */}
      <div className="flex gap-1 bg-muted rounded-xl p-1 w-full sm:w-fit">
        {tabs.map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            onClick={() => setTab(id)}
            className={`flex items-center gap-1.5 py-2 px-3 sm:px-4 rounded-lg text-sm font-medium transition-colors ${
              tab === id
                ? 'bg-background text-foreground shadow-sm'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            <Icon className="h-3.5 w-3.5 shrink-0" />
            {label}
          </button>
        ))}
      </div>

      {/* ── Current Shift Tab ─────────────────────────────────────────────── */}
      {tab === 'current' && (
        <div className="grid grid-cols-1 lg:grid-cols-5 gap-4">
          {/* Left column — status + action */}
          <div className="lg:col-span-2 space-y-4">
            {/* Status card */}
            <Card>
              <CardContent className="p-5">
                {isOpen && session ? (
                  <div className="space-y-4">
                    <div className="flex items-center gap-2">
                      <span className="size-2.5 rounded-full bg-green-500 animate-pulse shrink-0" />
                      <span className="text-sm font-semibold text-green-700">Shift Active</span>
                    </div>
                    <ElapsedTimer since={session.opened_at} />
                    <div className="space-y-1 text-xs text-muted-foreground">
                      <p>
                        Started:{' '}
                        <span className="font-medium text-foreground">
                          {new Date(session.opened_at).toLocaleTimeString('en-KE', {
                            hour: '2-digit', minute: '2-digit', timeZone: getActiveTimeZone(),
                          })}
                        </span>
                      </p>
                      {handlesCash && session.float_amount > 0 && (
                        <p>
                          Opening float:{' '}
                          <span className="font-medium text-foreground">
                            {formatCurrency(session.float_amount, currency)}
                          </span>
                        </p>
                      )}
                    </div>
                  </div>
                ) : (
                  <div className="flex items-center gap-4">
                    <div className="size-12 rounded-2xl bg-muted flex items-center justify-center shrink-0">
                      <Clock className="h-5 w-5 text-muted-foreground" />
                    </div>
                    <div>
                      <p className="font-semibold">No Active Shift</p>
                      <p className="text-sm text-muted-foreground mt-0.5">
                        {handlesCash
                          ? 'Enter your opening float and start your shift'
                          : 'Start your shift to begin tracking orders'}
                      </p>
                    </div>
                  </div>
                )}
              </CardContent>
            </Card>

            {/* Action card */}
            <Card>
              <CardContent className="p-5 space-y-4">
                {!isOpen && handlesCash && (
                  <label className="block">
                    <span className="text-sm font-medium">Opening Float ({currency})</span>
                    <div className="relative mt-1.5">
                      <DollarSign className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                      <input
                        type="number"
                        min="0"
                        step="100"
                        value={openingFloat}
                        onChange={(e) => setOpeningFloat(e.target.value)}
                        placeholder="0.00"
                        className="w-full pl-9 pr-4 py-2.5 rounded-xl border border-input bg-background text-foreground focus:outline-none focus:ring-2 focus:ring-ring text-sm"
                      />
                    </div>
                    <p className="text-xs text-muted-foreground mt-1">
                      Cash placed in the drawer at shift start
                    </p>
                  </label>
                )}

                {isOpen ? (
                  <Button
                    onClick={() =>
                      handlesCash ? setCloseDialogOpen(true) : handleClose({ closing_float: 0 })
                    }
                    disabled={busy}
                    className="w-full bg-destructive text-destructive-foreground hover:bg-destructive/90 py-6 text-base font-semibold"
                  >
                    {busy
                      ? <Loader2 className="h-5 w-5 animate-spin mr-2" />
                      : <LogOut className="h-5 w-5 mr-2" />
                    }
                    End Shift
                  </Button>
                ) : (
                  <Button
                    onClick={handleOpen}
                    disabled={busy}
                    className="w-full py-6 text-base font-semibold"
                  >
                    {busy
                      ? <Loader2 className="h-5 w-5 animate-spin mr-2" />
                      : <LogIn className="h-5 w-5 mr-2" />
                    }
                    Start Shift
                  </Button>
                )}
              </CardContent>
            </Card>
          </div>

          {/* Right column — stats (only when shift open) */}
          {isOpen && summary ? (
            <div className="lg:col-span-3 space-y-4">
              {/* Stats grid */}
              <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-2 xl:grid-cols-4 gap-3">
                {[
                  { label: 'Orders', value: summary.order_count.toString(), icon: ShoppingCart },
                  { label: 'Revenue', value: formatCurrency(summary.total_revenue, currency), icon: BarChart3 },
                  { label: 'Expected Cash', value: formatCurrency(summary.expected_cash, currency), icon: DollarSign },
                  { label: 'Voids', value: summary.void_count.toString(), icon: TrendingDown },
                ].map(({ label, value, icon: Icon }) => (
                  <Card key={label}>
                    <CardContent className="p-4 flex flex-col gap-1.5">
                      <div className="flex items-center gap-1.5 text-muted-foreground">
                        <Icon className="h-3.5 w-3.5" />
                        <span className="text-xs">{label}</span>
                      </div>
                      <p className="font-bold text-sm truncate">{value}</p>
                    </CardContent>
                  </Card>
                ))}
              </div>

              {/* Tender breakdown */}
              {summary.tender_breakdown && summary.tender_breakdown.length > 0 && (
                <Card>
                  <CardContent className="p-4">
                    <p className="text-xs font-bold uppercase tracking-wider text-muted-foreground mb-3">
                      Payment Breakdown
                    </p>
                    <div className="space-y-2.5">
                      {summary.tender_breakdown.map((t) => (
                        <div key={t.type} className="flex items-center justify-between text-sm">
                          <div className="flex items-center gap-2">
                            {t.type === 'cash'
                              ? <Banknote className="h-4 w-4 text-green-600" />
                              : <CreditCard className="h-4 w-4 text-blue-600" />
                            }
                            <span className="text-foreground capitalize">{t.name || t.type}</span>
                            <span className="text-xs text-muted-foreground">×{t.count}</span>
                          </div>
                          <span className="font-semibold">{formatCurrency(t.amount, currency)}</span>
                        </div>
                      ))}
                    </div>
                    {summary.total_refunds > 0 && (
                      <div className="flex items-center justify-between text-sm border-t mt-3 pt-3 text-muted-foreground">
                        <span>Refunds ({summary.refund_count})</span>
                        <span className="text-red-500 font-semibold">
                          − {formatCurrency(summary.total_refunds, currency)}
                        </span>
                      </div>
                    )}
                  </CardContent>
                </Card>
              )}
            </div>
          ) : (
            /* No shift open — placeholder on right */
            <div className="lg:col-span-3 hidden lg:flex items-center justify-center">
              <div className="text-center text-muted-foreground">
                <Clock className="h-12 w-12 mx-auto mb-3 opacity-20" />
                <p className="text-sm">Start your shift to see live stats</p>
              </div>
            </div>
          )}
        </div>
      )}

      {/* ── History Tab ───────────────────────────────────────────────────── */}
      {tab === 'history' && (
        <div className="space-y-4">
          {/* Filters: period + status */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex flex-wrap gap-1">
              {([
                { key: 'all',   label: 'All' },
                { key: 'today', label: 'Today' },
                { key: 'week',  label: 'This Week' },
                { key: 'month', label: 'This Month' },
                { key: 'custom', label: 'Custom' },
              ] as const).map(({ key, label }) => (
                <button
                  key={key}
                  onClick={() => { setHistoryPeriod(key); resetHistoryPage(); }}
                  className={`px-2.5 py-1 rounded-full text-xs font-semibold transition-colors ${
                    historyPeriod === key
                      ? 'bg-primary text-primary-foreground shadow-sm'
                      : 'bg-card border border-border text-muted-foreground hover:text-foreground'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            {historyPeriod === 'custom' && (
              <DateRangePicker
                value={{ from: historyCustomFrom, to: historyCustomTo }}
                onChange={(r) => { setHistoryCustomFrom(r.from); setHistoryCustomTo(r.to); resetHistoryPage(); }}
                className="w-56"
              />
            )}

            <select
              value={historyStatus}
              onChange={(e) => { setHistoryStatus(e.target.value as 'all' | 'open' | 'closed'); resetHistoryPage(); }}
              className="rounded-lg border border-border bg-card px-2 py-1 text-xs font-semibold text-foreground"
              aria-label="Filter by status"
            >
              <option value="all">All statuses</option>
              <option value="open">Open</option>
              <option value="closed">Closed</option>
            </select>

            {historyFetching && <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" />}
          </div>

          {historyLoading ? (
            <div className="flex items-center justify-center py-20">
              <Loader2 className="h-6 w-6 animate-spin text-primary" />
            </div>
          ) : (
            <>
              <HistoryTable rows={historyRows} currency={currency} />

              {/* Pagination */}
              {historyTotalPages > 1 && (
                <div className="flex items-center justify-between pt-1">
                  <p className="text-xs text-muted-foreground">
                    Page {historyPage} of {historyTotalPages} · {historyTotal} shift{historyTotal === 1 ? '' : 's'}
                  </p>
                  <div className="flex items-center gap-1">
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={historyPage <= 1}
                      onClick={() => setHistoryPage((p) => Math.max(1, p - 1))}
                    >
                      Prev
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={historyPage >= historyTotalPages}
                      onClick={() => setHistoryPage((p) => Math.min(historyTotalPages, p + 1))}
                    >
                      Next
                    </Button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* ── Team Tab (manager+): who is currently on shift ────────────────── */}
      {tab === 'team' && <TeamOnShiftPanel />}

      {/* ── Planner Tab (manager+) ─────────────────────────────────────── */}
      {tab === 'planner' && <ShiftPlannerPanel />}

      {/* ── Leave Approval Tab (manager+) ──────────────────────────────── */}
      {tab === 'leave' && <LeaveApprovalPanel />}

      {/* ── Rotations Tab (manager+) ────────────────────────────────────── */}
      {tab === 'rotations' && <ShiftRotationPanel />}

      {/* Close shift dialog (cashier only) */}
      <ShiftCloseDialog
        open={closeDialogOpen}
        onOpenChange={setCloseDialogOpen}
        expectedCash={summary?.expected_cash ?? 0}
        onConfirm={handleClose}
        isLoading={closeShift.isPending}
      />

      {/* Close-of-day deposit instruction (C10), only when treasury gave one at close. */}
      {depositInstruction && (
        <div className="fixed inset-0 z-50 flex items-center justify-center">
          <div className="fixed inset-0 bg-black/50" onClick={() => setDepositInstruction(null)} />
          <div className="relative z-51 w-full max-w-md mx-4 bg-card border border-border rounded-2xl p-5 space-y-3">
            <DepositInstructionCard instruction={depositInstruction} currency={currency} />
            <p className="text-xs text-muted-foreground">It is also on the printed shift report.</p>
            <Button className="w-full" onClick={() => setDepositInstruction(null)}>Done</Button>
          </div>
        </div>
      )}
    </div>
  );
}

// ── Outlet-context states ──────────────────────────────────────────────────────
// The shifts module is in EVERY use-case's module list, so a "Module Not Available"
// here was never really about the module — it was the use_case being unresolved while
// the outlet/posSettings/profile were still loading. We disambiguate three states so
// the genuine ModuleUnavailable case is the only one that shows the error.

function ShiftsResolving() {
  return (
    <div className="flex flex-col items-center justify-center min-h-[60vh] gap-3">
      <Loader2 className="h-8 w-8 animate-spin text-primary" />
      <p className="text-sm text-muted-foreground">Loading your outlet…</p>
    </div>
  );
}

function ShiftsNeedsOutlet() {
  const { orgSlug } = useParams<{ orgSlug: string }>();
  return (
    <div className="flex flex-col items-center justify-center min-h-[60vh] p-8 text-center">
      <div className="h-16 w-16 rounded-2xl bg-muted flex items-center justify-center mb-4">
        <Building2 className="h-7 w-7 text-muted-foreground" />
      </div>
      <h2 className="text-lg font-bold text-foreground font-display mb-1">Select an outlet</h2>
      <p className="text-sm text-muted-foreground max-w-sm mb-6">
        Pick the outlet you're working at to clock in and manage your shift.
      </p>
      <Link
        href={`/${orgSlug}/auth/select-outlet`}
        className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-primary text-primary-foreground text-sm font-semibold hover:bg-primary/90 transition-colors"
      >
        Choose an outlet
      </Link>
    </div>
  );
}

export default function ShiftsPageGated() {
  // Resolve the outlet/use-case state first so we never flash "Module Not Available"
  // while the context is still hydrating (b) or simply unselected (c). The genuine
  // module-unavailable fallback only fires once the use case is RESOLVED and excludes
  // shifts (which, in practice, no use case does — shifts is in every list).
  const { isResolving, needsOutlet } = useModuleAccess();

  if (isResolving) return <ShiftsResolving />;
  if (needsOutlet) return <ShiftsNeedsOutlet />;

  return (
    <ModuleGate moduleKey="shifts" fallback={<ModuleUnavailablePage moduleKey="shifts" />}>
      <ShiftsPage />
    </ModuleGate>
  );
}
