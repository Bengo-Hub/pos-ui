/**
 * The seven days of a roster week, as plain dates (YYYY-MM-DD).
 *
 * The planners used to build local midnights and turn them into a day with `toISOString`. In
 * Nairobi local midnight is still yesterday in UTC, so every cell read the day before.
 */
import { addDays } from '@bengo-hub/shared-ui-lib/format';

const DAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export interface WeekDay {
  /** YYYY-MM-DD */
  day: string;
  /** 0 is Sunday, the way the staff schedule stores it. */
  weekday: number;
  short: string;
  dayOfMonth: number;
}

/** 0 for Sunday to 6 for Saturday. */
export function weekdayOf(day: string): number {
  return new Date(`${day}T00:00:00Z`).getUTCDay();
}

/** The Sunday on or before the day: the shift planner's week runs Sunday to Saturday. */
export function sundayOf(day: string): string {
  return addDays(day, -weekdayOf(day));
}

export function weekDays(start: string): WeekDay[] {
  return Array.from({ length: 7 }, (_, i) => {
    const day = addDays(start, i);
    const weekday = weekdayOf(day);
    return { day, weekday, short: DAY_SHORT[weekday], dayOfMonth: Number(day.slice(8)) };
  });
}

/** The day of a repeating roster (1 to cycleDays) that a date falls on. */
export function cycleDayOf(day: string, startDate: string, cycleDays: number): number {
  const days = Math.round((Date.parse(day) - Date.parse(startDate.slice(0, 10))) / 86_400_000);
  return ((days % cycleDays) + cycleDays) % cycleDays + 1;
}
