import { test, expect, type Page } from '@playwright/test';
import { DEMO_OUTLETS, DEMO_PINS, pinLogin } from './docs-capture/lib/pin-login';
import { ORG } from './support/discount-fixtures';
import { fakeApi } from './support/fake-api';

/**
 * A return of a sale paid with loyalty points gives that part back as points, so the return page
 * must tell the cashier to hand over only the rest.
 *
 * Signs in to the demo tenant, but answers every call about the return itself, so nothing is stored.
 *
 * Against a local production build, whose API address comes from .env.local:
 *   BASE_URL=http://localhost:4190 POS_UI_BUILD_API=http://localhost:4006 CI=true \
 *     npx playwright test e2e/return-points.spec.ts
 */

const ID = '00000000-0000-4000-8000-0000000000a1';

/** Opens an approved cash return of 580 with this points part and records what completing it sends. */
async function openReturn(page: Page, extra: Record<string, unknown>) {
  const ret: Record<string, unknown> = {
    id: ID, return_number: 'RET-1', order_id: '00000000-0000-4000-8000-0000000000b1', order_number: 'T00001',
    outlet_name: 'Demo', return_type: 'refund', status: 'approved', reason: 'Changed mind', reason_code: 'changed_mind',
    refund_amount: 580, refund_channel: 'cash', requested_by: ID, metadata: {},
    created_at: '2026-01-05T09:00:00Z', updated_at: '2026-01-05T09:00:00Z', edges: { lines: [] }, ...extra,
  };
  const sent: Record<string, unknown>[] = [];
  const { blocked } = await fakeApi(page, (req, path) => {
    if (!path.includes(`/pos/returns/${ID}`)) return undefined;
    if (req.method() === 'POST' && path.endsWith('/complete')) {
      sent.push(req.postDataJSON());
      const value = Number(ret.points_part ?? 0);
      Object.assign(ret, {
        status: 'completed', points_part: undefined,
        refund_channel: value >= 580 ? 'loyalty' : 'cash',
        metadata: value > 0 ? { points_value: value, points_returned: value * 2 } : {},
      });
      return { status: 200, body: ret };
    }
    if (req.method() === 'GET' && path.endsWith(ID)) return { status: 200, body: ret };
    return { status: 404, body: { error: 'not faked' } };
  });
  await pinLogin(page, { pin: DEMO_PINS.admin, outletName: DEMO_OUTLETS.retail });
  await page.goto(`/${ORG}/returns/${ID}`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByText('Complete Return').first()).toBeVisible({ timeout: 30_000 });
  return { sent, blocked };
}

const summary = (page: Page) => page.getByText(/^Completing will/);

test.use({ serviceWorkers: 'block', actionTimeout: 30_000 });

test.describe('a return of a sale paid with points', () => {
  test.setTimeout(150_000);

  test('part points: the page asks for the rest in cash and then shows the points given back', async ({ page }) => {
    const { sent, blocked } = await openReturn(page, { points_part: 200 });
    await expect(summary(page)).toContainText(/380(\.00)?\s+refund via Cash/);
    await expect(summary(page)).toContainText(/200(\.00)?\s+back as loyalty points/);
    await expect(summary(page)).not.toContainText('580');
    await expect(page.getByText('Comes Back as Points')).toBeVisible();

    await page.getByRole('button', { name: 'Complete Return' }).click();
    await expect(page.getByText('Given Back as Points')).toBeVisible();
    await expect(page.getByText(/\(400 points\)/)).toBeVisible();
    expect(sent).toHaveLength(1);
    expect(blocked.filter((b) => b.includes('/returns'))).toHaveLength(0);
  });

  test('all points: no money and no refund method to pick', async ({ page }) => {
    await openReturn(page, { points_part: 580 });
    await expect(summary(page)).toContainText(/580(\.00)?\s+back as loyalty points/);
    await expect(summary(page)).not.toContainText('refund via');
    await expect(page.getByText('Confirm Refund Method')).toHaveCount(0);

    await page.getByRole('button', { name: 'Complete Return' }).click();
    await expect(page.getByText('Loyalty points', { exact: true })).toBeVisible();
  });

  test('no points: the page is as before', async ({ page }) => {
    await openReturn(page, {});
    await expect(summary(page)).toContainText(/580(\.00)?\s+refund via Cash/);
    await expect(page.getByText('Confirm Refund Method')).toBeVisible();
    await expect(page.getByText(/loyalty points/i)).toHaveCount(0);
  });
});
