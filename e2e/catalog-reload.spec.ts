import { test, expect, type Page } from '@playwright/test';
import { DEMO_OUTLETS, DEMO_PINS, pinLogin } from './docs-capture/lib/pin-login';
import { ORG, productSearchInput } from './support/discount-fixtures';
import { fakeApi } from './support/fake-api';

/**
 * How often the till loads the product list, and what it shows when it cannot.
 *
 * The products come from the demo tenant. The test answers the catalog version, the order and the
 * payment itself and blocks any other write, so nothing is sold or stored.
 *
 * Against a local production build, whose API address comes from .env.local:
 *   BASE_URL=http://localhost:4190 POS_UI_BUILD_API=http://localhost:4006 CI=true \
 *     npx playwright test e2e/catalog-reload.spec.ts
 */

class FakeCatalog {
  /** What GET /catalog/version answers. */
  version = 1;
  /** Answer every product read with this status instead of the products. */
  refuse: number | null = null;
  /** Full reloads of the product list: its first page, 500 products long. */
  reloads = 0;
  versionReads = 0;
  tillTotal = 0;
  orders = 0;

  async install(page: Page) {
    await fakeApi(page, (req, path) => {
      if (path.endsWith('/catalog/version')) {
        this.versionReads++;
        return { status: 200, body: { version: `1-1-${this.version}` } };
      }
      if (path.endsWith('/catalog/items') && req.method() === 'GET') {
        const query = new URL(req.url()).searchParams;
        if (query.get('limit') === '500' && query.get('page') === '1') this.reloads++;
        return this.refuse ? { status: this.refuse, body: { error: 'refused by the test' } } : undefined;
      }
      if (req.method() === 'POST' && path.endsWith('/pos/orders')) {
        this.orders++;
        return { status: 201, body: this.order('draft') };
      }
      if (req.method() === 'POST' && path.endsWith(`/pos/orders/${ORDER_ID}/payments/intent`)) {
        this.version++; // inventory books the sale, which changes the stock
        return { status: 201, body: { payment_intent_id: '', initiate_url: '', is_cash: true, order_status: 'completed', outstanding: 0 } };
      }
      if (req.method() === 'GET' && path.endsWith(`/pos/orders/${ORDER_ID}`)) return { status: 200, body: this.order('completed') };
      return undefined;
    });
  }

  private order(status: string) {
    return { id: ORDER_ID, order_number: 'T00001', status, total_amount: this.tillTotal, paid_total: status === 'completed' ? this.tillTotal : 0, edges: { lines: [] } };
  }
}

const ORDER_ID = '00000000-0000-4000-8000-000000000001';
const ITEM = 'Dishwashing Liquid 750ml';

test.use({ serviceWorkers: 'block', actionTimeout: 30_000 });

test.describe('loading the product list', () => {
  test.setTimeout(150_000);
  let catalog: FakeCatalog;

  const cards = (page: Page) => page.getByTestId('pos-product-card');
  const unavailable = (page: Page) => page.getByTestId('pos-catalog-unavailable');
  const openTill = async (page: Page) => {
    await pinLogin(page, { pin: DEMO_PINS.cashier, outletName: DEMO_OUTLETS.retail });
    await page.goto(`/${ORG}/order`, { waitUntil: 'domcontentloaded' });
    await expect(productSearchInput(page)).toBeVisible({ timeout: 30_000 });
  };
  /** The list is on the device once its version is noted there. */
  const savedVersion = (page: Page) => page.evaluate(() => {
    const key = Object.keys(localStorage).find((k) => k.startsWith('pos-catalog-saved:'));
    return key ? (JSON.parse(localStorage.getItem(key)!).version as string) : '';
  });

  test.beforeEach(async ({ page }) => {
    catalog = new FakeCatalog();
    await catalog.install(page);
  });

  for (const status of [429, 500]) {
    test(`a list refused with ${status} is not shown as an empty shop`, async ({ page }) => {
      catalog.refuse = status;
      await openTill(page);
      await expect(unavailable(page)).toContainText('Products could not be loaded', { timeout: 60_000 });
      await expect(page.getByText('No items found')).toHaveCount(0);

      catalog.refuse = null;
      await unavailable(page).getByRole('button', { name: 'Try again' }).click();
      await expect(cards(page).first()).toBeVisible({ timeout: 30_000 });
      await expect(unavailable(page)).toHaveCount(0);
    });
  }

  test('a search without a match still says so', async ({ page }) => {
    await openTill(page);
    await expect(cards(page).first()).toBeVisible({ timeout: 30_000 });
    await productSearchInput(page).fill('zzqxjv no such product');
    await expect(page.getByText('No items found')).toBeVisible();
    await expect(unavailable(page)).toHaveCount(0);
  });

  test('opening the page again does not load an unchanged list again', async ({ page }) => {
    await openTill(page);
    await expect(cards(page).first()).toBeVisible({ timeout: 30_000 });
    await expect.poll(() => savedVersion(page), { timeout: 30_000 }).toMatch(/\/1-1-1$/);
    const reloads = catalog.reloads;
    const versionReads = catalog.versionReads;

    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(cards(page).first()).toBeVisible({ timeout: 30_000 });
    await expect.poll(() => catalog.versionReads).toBeGreaterThan(versionReads);
    await page.waitForTimeout(5_000); // long enough for a reload that should not happen
    expect(catalog.reloads).toBe(reloads);
  });

  test('a sale loads the list once', async ({ page }) => {
    await openTill(page);
    await productSearchInput(page).fill(ITEM);
    await cards(page).filter({ hasText: ITEM }).first().click();
    await expect.poll(() => savedVersion(page), { timeout: 30_000 }).toMatch(/\/1-1-1$/);
    const reloads = catalog.reloads;

    const header = await page.getByRole('button', { name: 'Clear all' }).locator('..').innerText();
    catalog.tillTotal = Math.ceil(parseFloat(header.replace(/[^\d.]/g, '')));
    await page.locator('[data-testid="pos-tender-cash"]:visible').first().click();
    await page.locator('[data-testid="pos-confirm-cash"]:visible').first().click();
    await expect(page.getByText(/Order T00001 paid!/)).toBeVisible();

    await expect.poll(() => savedVersion(page), { timeout: 30_000 }).toMatch(/\/1-1-2$/);
    await page.waitForTimeout(5_000);
    expect(catalog.reloads - reloads).toBe(1);
    expect(catalog.orders).toBe(1);
  });
});
