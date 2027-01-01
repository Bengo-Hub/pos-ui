/**
 * For companies with ERP a shift on the till also clocks the person in and out, but only at work:
 * on one of the outlet's own tills or inside the workplace's fence. The ERP decides (pos-api
 * /devices/current/clock-check). This file asks, fetches the browser's location only when the
 * answer needs one, and puts the result into words.
 */

export interface ShiftLocation {
  lat: number;
  lng: number;
  accuracy_m: number;
}

export interface ClockCheck {
  /** False when shifts say nothing about this person's attendance. */
  follows: boolean;
  /** True when a shift started or ended here clocks the person in or out. */
  counts: boolean;
  reason?: 'location_needed' | 'outside' | 'no_site' | string;
  /** Where the person is in their day: not clocked in yet, at work, clocked out. */
  state?: 'out' | 'in' | 'done' | string;
  own_till?: boolean;
  /** The ERP could not be asked. */
  unavailable?: boolean;
  fence?: { site_name?: string; distance_m?: number };
}

/** Why a browser gave no location. */
export type LocationProblem = 'denied' | 'not_found' | 'no_answer' | 'unsupported';

export type Located = { location: ShiftLocation } | { problem: LocationProblem };

/** What is known about the place a shift is started or ended at. */
export interface ShiftPlace {
  check: ClockCheck;
  location?: ShiftLocation;
  problem?: LocationProblem;
}

export const NOT_FOLLOWED: ShiftPlace = { check: { follows: false, counts: false } };

type GeoSource = Pick<Geolocation, 'getCurrentPosition'>;

/**
 * Asks the browser once where it is. The browser's own timeout does not run while its permission
 * question is open (W3C Geolocation), so limitMs caps the whole wait: a shift must start even when
 * nobody answers the question.
 */
export function locateOnce(
  geo: GeoSource | undefined = typeof navigator === 'undefined' ? undefined : navigator.geolocation,
  limitMs = 20_000,
): Promise<Located> {
  if (!geo) return Promise.resolve({ problem: 'unsupported' });
  return new Promise((resolve) => {
    const limit = setTimeout(() => resolve({ problem: 'no_answer' }), limitMs);
    const done = (answer: Located) => {
      clearTimeout(limit);
      resolve(answer);
    };
    geo.getCurrentPosition(
      ({ coords }) => done({ location: { lat: coords.latitude, lng: coords.longitude, accuracy_m: coords.accuracy } }),
      (error) => done({ problem: error.code === 1 ? 'denied' : 'not_found' }),
      { enableHighAccuracy: true, timeout: 12_000, maximumAge: 0 },
    );
  });
}

/** Asks the ERP what a shift does here, and asks the browser for a location only when that is needed. */
export async function findShiftPlace(
  ask: (location?: ShiftLocation) => Promise<ClockCheck>,
  locate: () => Promise<Located> = locateOnce,
): Promise<ShiftPlace> {
  const first = await ask();
  if (!first.follows || first.counts || first.reason !== 'location_needed') return { check: first };
  const found = await locate();
  if ('problem' in found) return { check: first, problem: found.problem };
  return { check: await ask(found.location), location: found.location };
}

export function distanceText(metres: number): string {
  return metres < 995 ? `${Math.max(10, Math.round(metres / 10) * 10)} m` : `${(metres / 1000).toFixed(1)} km`;
}

/** Why this place does not count, as one sentence. */
function placeProblem({ check, problem }: ShiftPlace): string {
  if (check.reason === 'outside') {
    const site = check.fence?.site_name || 'your workplace';
    return check.fence?.distance_m ? `You are about ${distanceText(check.fence.distance_m)} away from ${site}.` : `You are not at ${site}.`;
  }
  if (problem === 'denied') return 'This browser is not allowed to share its location.';
  if (problem) return 'This browser did not give its location.';
  return "This browser is not one of the outlet's tills.";
}

export interface ShiftNote {
  tone: 'success' | 'warning';
  title: string;
  detail?: string;
}

/** What to say after a shift has started. */
export function startedNote(place: ShiftPlace): ShiftNote {
  const { check } = place;
  if (check.unavailable && !check.own_till) {
    return { tone: 'warning', title: 'Shift started', detail: 'Your clock-in could not be checked. At work, clock in at the station too.' };
  }
  if (!check.follows || check.state === 'in' || check.state === 'done') return { tone: 'success', title: 'Shift started' };
  if (check.counts) return { tone: 'success', title: 'Shift started', detail: 'You are clocked in.' };
  return {
    tone: 'warning',
    title: 'Shift started, but you are not clocked in',
    detail: `${placeProblem(place)} Clock in at the station or on a till at the outlet.`,
  };
}

/** What ending the shift does to the person's attendance; undefined when it does nothing. */
export function endingNote(place: ShiftPlace): string | undefined {
  const { check } = place;
  if (check.unavailable) return 'If you are clocked in, this can also clock you out.';
  if (!check.follows) return undefined;
  if (check.state === 'out') return 'You are not clocked in, so this ends only the shift.';
  if (check.state === 'done') return 'You are already clocked out, so this ends only the shift.';
  if (check.counts) return 'This also clocks you out for today.';
  return `This ends only the shift and does not clock you out. ${placeProblem(place)} Clock out at the station or on a till at the outlet.`;
}
