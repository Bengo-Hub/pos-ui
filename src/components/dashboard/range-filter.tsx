'use client';

/**
 * Dashboard date filter: Day (default), Week, Bi-Weekly, Monthly, Quarterly, Semi-Annual and Annual
 * calendar periods with arrows to earlier ones, plus a Custom range via the DateRangePicker.
 * Powers both the KPI cards (useDashboardSummary) and the dashboard charts, so every widget on a
 * role dashboard stays in sync with a single selection. The days come from lib/dashboard-range.
 */

import { useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { DateRangePicker, type DateRange } from '@/components/ui/date-range-picker';
import { dashboardRange, type DashboardRange, type RangePreset } from '@/lib/dashboard-range';
import { todayISO } from '@/lib/user-timezone';
import { cn } from '@/lib/utils';

export type { DashboardRange, RangePreset } from '@/lib/dashboard-range';

const PRESET_LABELS: { id: RangePreset; label: string }[] = [
  { id: 'day', label: 'Day' },
  { id: 'week', label: 'Week' },
  { id: 'biweekly', label: 'Bi-Weekly' },
  { id: 'monthly', label: 'Monthly' },
  { id: 'quarterly', label: 'Quarterly' },
  { id: 'semiannual', label: 'Semi-Annual' },
  { id: 'annual', label: 'Annual' },
  { id: 'custom', label: 'Custom' },
];

export interface DashboardRangeFilterProps {
  range: DashboardRange;
  /** How many periods back the arrows have stepped; 0 is the running one. */
  back: number;
  setBack: (back: number) => void;
  setPreset: (p: RangePreset) => void;
  custom: DateRange;
  setCustom: (r: DateRange) => void;
}

/** The selected range, and `filter` to spread on DashboardRangeFilter. */
export function useDashboardRange(): { range: DashboardRange; filter: DashboardRangeFilterProps } {
  const today = todayISO();
  const [{ preset, back }, setSelection] = useState<{ preset: RangePreset; back: number }>({ preset: 'day', back: 0 });
  const [custom, setCustom] = useState<DateRange>({ from: today, to: today });
  // Memoized so every chart and query below gets the same range object until the preset, the
  // custom dates or the calendar day change. A fresh object per render re-rendered every chart on
  // each dashboard refetch. `today` is an input so the presets still roll over at midnight.
  const range = useMemo(() => dashboardRange(preset, back, custom, today), [preset, back, custom, today]);
  return {
    range,
    filter: {
      range,
      back,
      setBack: (n) => setSelection({ preset, back: Math.max(0, n) }),
      setPreset: (p) => setSelection({ preset: p, back: 0 }),
      custom,
      setCustom,
    },
  };
}

const stepButton =
  'size-7 shrink-0 rounded-md border border-border flex items-center justify-center text-muted-foreground transition-colors hover:text-foreground hover:bg-accent disabled:opacity-40 disabled:pointer-events-none';

export function DashboardRangeFilter({ range, back, setBack, setPreset, custom, setCustom }: DashboardRangeFilterProps) {
  const { preset } = range;
  return (
    // min-w-0 + flex-1 (not w-full/w-auto) — this sits next to a shrink-0 refresh button inside a
    // flex row; without min-w-0 a flex item's default min-width:auto lets its content push the
    // WHOLE ROW (and with it the page) wider than the viewport instead of the inner pill strip
    // scrolling. flex-1 lets it claim the remaining row width so the scroller has something
    // bounded to actually scroll within.
    <div className="flex flex-wrap items-center gap-2 min-w-0 flex-1 sm:flex-initial">
      {/* Horizontal scroll (not wrap) on narrow phones — 8 pills wrapped into 3-4 rows ate too
       *  much vertical space; a single scrollable row matches how filter chips behave in most
       *  mobile apps. -mx-1 px-1 keeps the scroll edges from clipping the first/last pill's ring. */}
      <div className="flex gap-1 p-1 rounded-lg bg-accent/30 border border-border overflow-x-auto min-w-0 -mx-1 px-1 sm:mx-0 sm:px-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {PRESET_LABELS.map((p) => (
          <button
            key={p.id}
            type="button"
            aria-pressed={preset === p.id}
            onClick={() => setPreset(p.id)}
            className={cn(
              'px-3 py-1.5 rounded-md text-xs font-semibold whitespace-nowrap transition-all shrink-0',
              preset === p.id ? 'bg-card shadow-sm text-foreground' : 'text-muted-foreground hover:text-foreground',
            )}
          >
            {p.label}
          </button>
        ))}
      </div>
      {preset === 'custom' ? (
        <DateRangePicker value={custom} onChange={setCustom} className="w-60" />
      ) : (
        <div className="flex items-center gap-1.5">
          <button type="button" aria-label="Earlier period" title="Earlier period" className={stepButton} onClick={() => setBack(back + 1)}>
            <ChevronLeft className="h-4 w-4" />
          </button>
          <span data-testid="range-label" aria-live="polite" className="text-xs font-semibold text-foreground whitespace-nowrap tabular-nums text-center min-w-32">
            {range.label}
          </span>
          <button type="button" aria-label="Later period" title="Later period" className={stepButton} disabled={back === 0} onClick={() => setBack(back - 1)}>
            <ChevronRight className="h-4 w-4" />
          </button>
        </div>
      )}
    </div>
  );
}
