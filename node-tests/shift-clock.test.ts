// What a shift on the till does to attendance, and when the browser is asked for its location
// (src/lib/shift-clock.ts).
// Run from pos-ui/: node --experimental-strip-types --test node-tests/shift-clock.test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  distanceText, endingNote, findShiftPlace, locateOnce, startedNote, type ClockCheck, type Located, type ShiftLocation,
} from '../src/lib/shift-clock.ts';

const here: ShiftLocation = { lat: -1.29, lng: 36.82, accuracy_m: 20 };
const needs: ClockCheck = { follows: true, counts: false, reason: 'location_needed', state: 'out' };

function server(...answers: ClockCheck[]) {
  const asked: (ShiftLocation | undefined)[] = [];
  return { asked, ask: async (l?: ShiftLocation) => { asked.push(l); return answers[asked.length - 1]; } };
}

test('the location is asked for only when the answer needs one', async () => {
  const never = async (): Promise<Located> => { throw new Error('asked for a location'); };
  for (const answer of [
    { follows: false, counts: false },
    { follows: true, counts: true, state: 'out' },
    { follows: true, counts: false, reason: 'no_site', state: 'out' },
    { follows: false, counts: false, unavailable: true },
  ] as ClockCheck[]) {
    const s = server(answer);
    assert.deepEqual(await findShiftPlace(s.ask, never), { check: answer });
    assert.equal(s.asked.length, 1);
  }

  const s = server(needs, { follows: true, counts: true, state: 'out' });
  const place = await findShiftPlace(s.ask, async () => ({ location: here }));
  assert.deepEqual(s.asked, [undefined, here]);
  assert.equal(place.check.counts, true);
  assert.deepEqual(place.location, here);

  const refused = await findShiftPlace(server(needs).ask, async () => ({ problem: 'denied' }));
  assert.equal(refused.problem, 'denied');
  assert.equal(refused.location, undefined);
});

test('a browser that gives no location never holds the shift up', async () => {
  assert.deepEqual(await locateOnce(undefined), { problem: 'unsupported' });
  const ignored = { getCurrentPosition: () => {} } as unknown as Geolocation;
  assert.deepEqual(await locateOnce(ignored, 10), { problem: 'no_answer' });
  const error = (code: number) => ({ getCurrentPosition: (_: unknown, fail: (e: { code: number }) => void) => fail({ code }) }) as unknown as Geolocation;
  assert.deepEqual(await locateOnce(error(1)), { problem: 'denied' });
  assert.deepEqual(await locateOnce(error(3)), { problem: 'not_found' });
  const found = { getCurrentPosition: (ok: (p: unknown) => void) => ok({ coords: { latitude: here.lat, longitude: here.lng, accuracy: 20 } }) } as unknown as Geolocation;
  assert.deepEqual(await locateOnce(found), { location: here });
});

test('starting says whether the person is clocked in', () => {
  assert.deepEqual(startedNote({ check: { follows: false, counts: false } }), { tone: 'success', title: 'Shift started' });
  assert.equal(startedNote({ check: { follows: true, counts: true, state: 'out' } }).detail, 'You are clocked in.');
  assert.equal(startedNote({ check: { ...needs, state: 'in' }, problem: 'denied' }).tone, 'success');
  const outside = startedNote({ check: { follows: true, counts: false, reason: 'outside', state: 'out', fence: { site_name: 'Main gate', distance_m: 1112 } }, location: here });
  assert.equal(outside.tone, 'warning');
  assert.match(outside.title, /not clocked in/);
  assert.match(outside.detail ?? '', /about 1\.1 km away from Main gate/);
  assert.match(startedNote({ check: { ...needs, reason: 'no_site' } }).detail ?? '', /not one of the outlet's tills/);
  assert.match(startedNote({ check: needs, problem: 'denied' }).detail ?? '', /not allowed to share its location/);
  assert.equal(startedNote({ check: { follows: false, counts: false, unavailable: true } }).tone, 'warning');
  assert.equal(startedNote({ check: { follows: false, counts: false, unavailable: true, own_till: true } }).tone, 'success');
});

test('ending warns that it clocks the person out', () => {
  const at = (check: Partial<ClockCheck>) => endingNote({ check: { follows: true, counts: true, state: 'in', ...check } });
  assert.equal(at({}), 'This also clocks you out for today.');
  assert.equal(at({ follows: false }), undefined);
  assert.match(at({ state: 'out' }) ?? '', /not clocked in/);
  assert.match(at({ state: 'done' }) ?? '', /already clocked out/);
  assert.match(at({ counts: false, reason: 'outside', fence: { distance_m: 300 } }) ?? '', /does not clock you out\. You are about 300 m away from your workplace/);
  assert.match(at({ follows: false, unavailable: true }) ?? '', /can also clock you out/);
});

test('distances read well', () => {
  assert.deepEqual([4, 104, 994, 995, 12_340].map(distanceText), ['10 m', '100 m', '990 m', '1.0 km', '12.3 km']);
});
