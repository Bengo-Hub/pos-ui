/**
 * The days behind the dashboard and report buttons. Run: npm run test:unit
 *
 * A shop saw its "monthly" total fall overnight although it had sold: the button was the last 30
 * days, and a good day dropped out at the back. Every button is a real calendar period now.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { dashboardRange, pickGranularity, reportPeriod, trendRange } from '../src/lib/dashboard-range.ts';
import { cycleDayOf, sundayOf, weekDays } from '../src/lib/calendar-week.ts';

const days = (r: { from?: string; to?: string }) => [r.from, r.to];
const against = (r: { compareFrom?: string; compareTo?: string }) => [r.compareFrom, r.compareTo];

test('Monthly is the 1st to today, so a month never shrinks from one day to the next', () => {
  assert.deepEqual(days(dashboardRange('monthly', 0, {}, '2026-12-30')), ['2026-12-01', '2026-12-30']);
  assert.deepEqual(days(dashboardRange('monthly', 0, {}, '2026-12-31')), ['2026-12-01', '2026-12-31']);
});

test('a running month is compared with the same days of the month before, a whole one with the whole one', () => {
  assert.deepEqual(against(dashboardRange('monthly', 0, {}, '2026-12-15')), ['2026-11-01', '2026-11-15']);
  assert.deepEqual(against(dashboardRange('monthly', 1, {}, '2026-12-15')), ['2026-10-01', '2026-10-31']);
});

test('on 1 January one press back shows all of December', () => {
  assert.deepEqual(days(dashboardRange('monthly', 0, {}, '2027-01-01')), ['2027-01-01', '2027-01-01']);
  assert.deepEqual(days(dashboardRange('monthly', 1, {}, '2027-01-01')), ['2026-12-01', '2026-12-31']);
});

test('week, quarter, half year and year start on their real first day', () => {
  assert.equal(dashboardRange('week', 0, {}, '2026-12-31').from, '2026-12-28'); // a Monday
  assert.equal(dashboardRange('biweekly', 0, {}, '2026-12-31').from, '2026-12-21');
  assert.equal(dashboardRange('quarterly', 0, {}, '2026-12-31').from, '2026-10-01');
  assert.equal(dashboardRange('semiannual', 0, {}, '2026-12-31').from, '2026-07-01');
  assert.equal(dashboardRange('annual', 0, {}, '2026-12-31').from, '2026-01-01');
});

test('today sends no dates, and an earlier day does', () => {
  const today = dashboardRange('day', 0, {}, '2026-12-31');
  assert.deepEqual(days(today), [undefined, undefined]);
  assert.equal(today.chartFrom, '2026-12-31');
  assert.equal(today.isSingleDay, true);
  assert.deepEqual(days(dashboardRange('day', 1, {}, '2026-12-31')), ['2026-12-30', '2026-12-30']);
});

test('custom dates work half filled and the wrong way round, against the same number of days before', () => {
  const range = dashboardRange('custom', 0, { from: '2026-12-20', to: '2026-12-11' }, '2026-12-31');
  assert.deepEqual(days(range), ['2026-12-11', '2026-12-20']);
  assert.deepEqual(against(range), ['2026-12-01', '2026-12-10']);
  assert.deepEqual(days(dashboardRange('custom', 0, { from: '2026-12-20' }, '2026-12-31')), ['2026-12-20', '2026-12-20']);
});

test('the reports trend starts on the first day of a real week, month or year', () => {
  assert.deepEqual(days(trendRange('day', '2026-12-31')), ['2026-12-01', '2026-12-31']);
  assert.deepEqual(days(trendRange('week', '2026-12-31')), ['2026-10-12', '2026-12-31']);
  assert.deepEqual(days(trendRange('month', '2026-12-31')), ['2026-01-01', '2026-12-31']);
  assert.deepEqual(days(trendRange('year', '2026-12-31')), ['2022-01-01', '2026-12-31']);
});

test('report pages: This month is the month, Last 7 and 90 days count today', () => {
  assert.deepEqual(days(reportPeriod('today', '2026-12-31')), ['2026-12-31', '2026-12-31']);
  assert.deepEqual(days(reportPeriod('week', '2026-12-31')), ['2026-12-25', '2026-12-31']);
  assert.deepEqual(days(reportPeriod('month', '2026-12-31')), ['2026-12-01', '2026-12-31']);
  assert.deepEqual(days(reportPeriod('quarter', '2026-12-31')), ['2026-10-03', '2026-12-31']);
});

test('the chart buckets widen with the range', () => {
  assert.equal(pickGranularity('2026-12-01', '2026-12-31'), 'day');
  assert.equal(pickGranularity('2026-10-01', '2026-12-31'), 'week');
  assert.equal(pickGranularity('2026-01-01', '2026-12-31'), 'month');
});

test('the planner shows the dates themselves, not the day before', () => {
  assert.equal(sundayOf('2026-12-31'), '2026-12-27');
  assert.equal(sundayOf('2026-12-27'), '2026-12-27');
  const week = weekDays('2026-12-27');
  assert.deepEqual(week.map((d) => d.day), [
    '2026-12-27', '2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02',
  ]);
  assert.deepEqual(week[4], { day: '2026-12-31', weekday: 4, short: 'Thu', dayOfMonth: 31 });
});

test('a rotation starts on its own first day and repeats, also before its start', () => {
  assert.equal(cycleDayOf('2026-12-28', '2026-12-28T00:00:00Z', 7), 1);
  assert.equal(cycleDayOf('2026-12-31', '2026-12-28', 7), 4);
  assert.equal(cycleDayOf('2027-01-04', '2026-12-28', 7), 1);
  assert.equal(cycleDayOf('2026-12-27', '2026-12-28', 7), 7);
});
