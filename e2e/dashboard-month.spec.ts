import { test, expect } from '@playwright/test';
import { DEMO_OUTLETS, DEMO_PINS, pinLogin } from './docs-capture/lib/pin-login';
import { ORG } from './support/discount-fixtures';
import { fakeApi } from './support/fake-api';

/**
 * The dashboard's Monthly button is the month from the 1st, in the shop's time zone. It was the last
 * 30 days, so the total fell overnight whenever a good day dropped out at the back.
 *
 * The browser runs in another zone on purpose: the shop's days must not depend on the device.
 *
 * Against a local production build, whose API address comes from .env.local:
 *   BASE_URL=http://localhost:4190 POS_UI_BUILD_API=http://localhost:4006 CI=true \
 *     npx playwright test e2e/dashboard-month.spec.ts
 */

test.use({ serviceWorkers: 'block', actionTimeout: 30_000, timezoneId: 'Pacific/Kiritimati' });

/** Today in Nairobi, YYYY-MM-DD. */
const nairobiToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Nairobi' }).format(new Date());

/** The first and last day of the month before the given day. */
function monthBefore(day: string) {
  const [y, m] = day.split('-').map(Number);
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  return { from: iso(new Date(Date.UTC(y, m - 2, 1))), to: iso(new Date(Date.UTC(y, m - 1, 0))) };
}

test('Monthly asks for the 1st to today, and the arrow for the whole month before', async ({ page }) => {
  test.setTimeout(150_000);
  const asked: Record<string, string>[] = [];
  await fakeApi(page, (req, path) => {
    if (path.endsWith('/pos/reports/summary')) asked.push(Object.fromEntries(new URL(req.url()).searchParams));
    return undefined;
  });
  await pinLogin(page, { pin: DEMO_PINS.admin, outletName: DEMO_OUTLETS.retail });
  await page.goto(`/${ORG}/dashboard`, { waitUntil: 'domcontentloaded' });

  const last = () => asked[asked.length - 1] ?? {};
  const label = page.getByTestId('range-label').first();
  await expect(label).toBeVisible({ timeout: 60_000 });

  const today = nairobiToday();
  await page.getByRole('button', { name: 'Monthly', exact: true }).first().click();
  await expect.poll(() => last().from, { timeout: 30_000 }).toBe(`${today.slice(0, 8)}01`);
  expect(last().to).toBe(today);
  const before = monthBefore(today);
  expect(last().compare_from).toBe(before.from);
  await expect(label).toContainText(today.slice(0, 4));

  await page.getByRole('button', { name: 'Earlier period' }).first().click();
  await expect.poll(() => last().from, { timeout: 30_000 }).toBe(before.from);
  expect(last().to).toBe(before.to);
});
