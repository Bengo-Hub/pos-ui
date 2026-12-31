/**
 * The days behind the dashboard's Day, Week, Monthly ... buttons.
 *
 * Every button is a real calendar period of the business: Monthly is the 1st of the month to today,
 * not the last 30 days. A 30 day window lost its oldest day every night, so a shop saw its month
 * total fall by a whole day of sales after a good day. `back` steps to earlier periods, so last
 * month stays one press away on the 1st.
 */
import {
  addDays, formatDayRange, periodRange, previousRange, todayISO, type CalendarPeriod, type DayRange,
} from '@bengo-hub/shared-ui-lib/format';
import type { Granularity } from '@/hooks/useReports';

export type RangePreset = 'day' | 'week' | 'biweekly' | 'monthly' | 'quarterly' | 'semiannual' | 'annual' | 'custom';

const PERIODS: Record<Exclude<RangePreset, 'custom'>, CalendarPeriod> = {
  day: 'day',
  week: 'week',
  biweekly: 'two_weeks',
  monthly: 'month',
  quarterly: 'quarter',
  semiannual: 'half_year',
  annual: 'year',
};

const DAY_MS = 86_400_000;

function daysIn({ from, to }: DayRange): number {
  return Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS) + 1;
}

/** Bucket size for the trend chart, scaled to how wide the selected range is: a year by day would
 *  render an unreadable multi-hundred-point chart. */
export function pickGranularity(from: string, to: string): Granularity {
  const days = daysIn({ from, to });
  if (days <= 31) return 'day';
  if (days <= 120) return 'week';
  if (days <= 400) return 'month';
  return 'quarter';
}

export interface DashboardRange {
  preset: RangePreset;
  /** Undefined for today: without from/to the summary compares today so far with yesterday. */
  from?: string;
  to?: string;
  /** The days from/to are compared with, set whenever from/to are. */
  compareFrom?: string;
  compareTo?: string;
  /** Always set. The chart and list endpoints need real days. */
  chartFrom: string;
  chartTo: string;
  granularity: Granularity;
  /** "1 to 31 Dec 2026", shown next to the buttons so a figure says which days it covers. */
  label: string;
  /** KPI card sub-label, "vs 1 to 30 Nov 2026". */
  compareLabel: string;
  /** One day: the trend chart shows sales by hour instead of a single bar. */
  isSingleDay: boolean;
}

function build(preset: RangePreset, range: DayRange, compare: DayRange): DashboardRange {
  return {
    preset,
    from: range.from,
    to: range.to,
    compareFrom: compare.from,
    compareTo: compare.to,
    chartFrom: range.from,
    chartTo: range.to,
    granularity: pickGranularity(range.from, range.to),
    label: formatDayRange(range),
    compareLabel: `vs ${formatDayRange(compare)}`,
    isSingleDay: range.from === range.to,
  };
}

/** The range of a button, `back` periods ago. `custom` is only read for the Custom button. */
export function dashboardRange(preset: RangePreset, back: number, custom: Partial<DayRange>, today: string): DashboardRange {
  if (preset === 'custom') {
    const a = custom.from || custom.to || today;
    const b = custom.to || custom.from || today;
    // The two dates are typed one at a time, so they can pass through the wrong order.
    const range = a <= b ? { from: a, to: b } : { from: b, to: a };
    const last = addDays(range.from, -1);
    return build(preset, range, { from: addDays(last, 1 - daysIn(range)), to: last });
  }
  const period = PERIODS[preset];
  const range = periodRange(period, back, today);
  if (preset === 'day' && back <= 0) {
    return {
      preset, chartFrom: today, chartTo: today, granularity: 'day', label: formatDayRange(range),
      compareLabel: 'vs yesterday', isSingleDay: true,
    };
  }
  return build(preset, range, previousRange(period, range));
}

const TREND_MONTHS: Record<Exclude<Granularity, 'day' | 'week'>, { period: CalendarPeriod; back: number }> = {
  month: { period: 'month', back: 11 },
  quarter: { period: 'quarter', back: 7 },
  semiannual: { period: 'half_year', back: 5 },
  year: { period: 'year', back: 4 },
};

/**
 * The days of the Reports page: by day is this month day by day, by week the last 12 weeks, by month
 * the last 12 months and so on. Each starts on the first day of a real week, month or year, so the
 * first bar is a whole one.
 */
export function trendRange(granularity: Granularity, today: string): DayRange {
  if (granularity === 'day') return periodRange('month', 0, today);
  if (granularity === 'week') return { from: periodRange('week', 11, today).from, to: today };
  const { period, back } = TREND_MONTHS[granularity];
  return { from: periodRange(period, back, today).from, to: today };
}

/** The buttons of the report pages, whose labels are Today, Last 7 days, This month and Last 90 days. */
export function reportPeriod(period: 'today' | 'week' | 'month' | 'quarter', today: string = todayISO()): DayRange {
  if (period === 'month') return periodRange('month', 0, today);
  const days = { today: 1, week: 7, quarter: 90 }[period];
  return { from: addDays(today, 1 - days), to: today };
}
