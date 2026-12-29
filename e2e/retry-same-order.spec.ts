import { test, expect, type Page, type Route } from '@playwright/test';
import { DEMO_OUTLETS, DEMO_PINS, pinLogin } from './docs-capture/lib/pin-login';
import { ORG, productSearchInput } from './support/discount-fixtures';

/**
 * One cart makes one order. A payment that is declined, closed or falls short must be collected on
 * the order already made, never on a second one (alpha-china-market, December 2026).
 *
 * Signs in to the demo tenant for a real catalog, but answers every order and payment call itself
 * and blocks any other write, so nothing is sold or stored.
 *
 * Against a local production build, whose API address comes from .env.local:
 *   BASE_URL=http://localhost:4190 POS_UI_BUILD_API=http://localhost:4006 CI=true \
 *     npx playwright test e2e/retry-same-order.spec.ts
 */

const LIVE_API = process.env.POS_API_URL || 'https://posapi.codevertexafrica.com';
const BUILD_API = process.env.POS_UI_BUILD_API || LIVE_API;
/** Tells the login page which tenant it is on. It refuses calls from localhost, so it is proxied too. */
const SSO = process.env.SSO_URL || 'https://sso.codevertexafrica.com';

interface FakeOrder { id: string; number: string; body: any; status: string; total: number; paid: number }

/** The faked server: the test sets what a payment does and reads back what the till sent. */
class FakePos {
  orders: FakeOrder[] = [];
  payments: { orderId: string; amount: number; tenderMethod: string }[] = [];
  blocked: string[] = [];
  /** What the till shows. The real server prices the lines and their tax to the same figure. */
  tillTotal = 0;
  /** Server total for the next order, when it differs from the till. */
  nextTotal: number | null = null;
  pay: (order: FakeOrder, amount: number) => { status: number; body: unknown } = (order, amount) => {
    order.paid += amount;
    if (order.paid + 0.01 >= order.total) order.status = 'completed';
    return this.accepted(order);
  };

  accepted(order: FakeOrder) {
    const outstanding = order.status === 'completed' ? 0 : order.total - order.paid;
    return { status: 201, body: { payment_intent_id: '', initiate_url: '', is_cash: true, order_status: order.status, outstanding } };
  }

  json(o: FakeOrder) {
    return { id: o.id, order_number: o.number, status: o.status, total_amount: o.total, paid_total: o.paid, edges: { lines: [] } };
  }

  async install(page: Page) {
    const handle = async (route: Route) => {
      const req = route.request();
      const cors = {
        'access-control-allow-origin': new URL(page.url() === 'about:blank' ? req.url() : page.url()).origin,
        'access-control-allow-credentials': 'true',
        'access-control-allow-headers': req.headers()['access-control-request-headers'] ?? '*',
        'access-control-allow-methods': '*',
      };
      const reply = (status: number, body: unknown) =>
        route.fulfill({ status, headers: { ...cors, 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const path = new URL(req.url()).pathname;
      if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });

      if (req.method() === 'POST' && path.endsWith('/pos/orders')) {
        const body = req.postDataJSON();
        const n = this.orders.length + 1;
        const order: FakeOrder = {
          id: `00000000-0000-4000-8000-00000000000${n}`, number: `T0000${n}`, body, status: 'draft',
          total: this.nextTotal ?? this.tillTotal, paid: 0,
        };
        this.nextTotal = null;
        this.orders.push(order);
        return reply(201, this.json(order));
      }
      const own = this.orders.find((o) => path.includes(`/pos/orders/${o.id}`));
      if (own && req.method() === 'POST' && path.endsWith('/payments/intent')) {
        const body = req.postDataJSON();
        this.payments.push({ orderId: own.id, amount: body.amount, tenderMethod: body.tenderMethod });
        const res = this.pay(own, body.amount);
        return reply(res.status, res.body);
      }
      if (own && req.method() === 'GET' && path.endsWith(own.id)) return reply(200, this.json(own));
      if (own) return reply(404, { error: 'not faked' });

      const signIn = /\/(pin|auth|login|refresh|session)/i.test(path);
      if (req.method() !== 'GET' && !signIn) {
        this.blocked.push(`${req.method()} ${path}`);
        return reply(403, { error: 'blocked by the test' });
      }
      // Live event streams never finish, so a proxied read of one would hang.
      if ((req.headers().accept ?? '').includes('event-stream')) return route.abort();
      const res = await route.fetch({ url: req.url().replace(BUILD_API, LIVE_API) }).catch(() => null);
      if (!res) return route.abort();
      return route.fulfill({ response: res, headers: { ...res.headers(), ...cors } });
    };
    await page.route(`${BUILD_API}/**`, handle);
    await page.route(`${SSO}/**`, handle);
  }
}

test.use({ serviceWorkers: 'block' });

test.describe('a payment that does not go through keeps its order', () => {
  test.setTimeout(150_000);
  let pos: FakePos;

  // By name, not by place in the list: the list reorders while the catalog loads, and an item that
  // is out of stock asks for a manager instead of going into the cart.
  const FIRST = 'Dishwashing Liquid 750ml';
  const SECOND = 'Face Mask Sheet';
  const addItem = async (page: Page, name: string) => {
    await productSearchInput(page).fill(name);
    await page.getByTestId('pos-product-card').filter({ hasText: name }).first().click();
    await expect(productSearchInput(page)).toHaveValue('');
  };
  const payCash = async (page: Page) => {
    const header = await page.getByRole('button', { name: 'Clear all' }).locator('..').innerText();
    pos.tillTotal = Math.ceil(parseFloat(header.replace(/[^\d.]/g, '')));
    await page.locator('[data-testid="pos-tender-cash"]:visible').first().click();
    await page.locator('[data-testid="pos-confirm-cash"]:visible').first().click();
  };
  const closeCash = async (page: Page) => {
    const panel = page.locator('[data-testid="pos-confirm-cash"]:visible').first().locator('..');
    await panel.locator('button').first().click();
    await expect(page.locator('[data-testid="pos-confirm-cash"]:visible')).toHaveCount(0);
  };

  test.beforeEach(async ({ page }) => {
    pos = new FakePos();
    await pos.install(page);
    await pinLogin(page, { pin: DEMO_PINS.cashier, outletName: DEMO_OUTLETS.retail });
    await page.goto(`/${ORG}/order`, { waitUntil: 'domcontentloaded' });
    await expect(productSearchInput(page)).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('pos-product-card').first()).toBeVisible({ timeout: 30_000 });
    await addItem(page, FIRST);
    await expect(page.locator('[data-testid="pos-tender-cash"]:visible').first()).toBeEnabled();
  });

  test('declined, closed, then paid: one order', async ({ page }) => {
    const accept = pos.pay;
    pos.pay = () => ({ status: 400, body: { error: 'declined' } });
    await payCash(page);
    await expect.poll(() => pos.payments.length).toBe(1);
    await closeCash(page);

    pos.pay = accept;
    await payCash(page);
    await expect.poll(() => pos.payments.length).toBe(2);
    await expect(page.getByText(/Order T00001 paid!/)).toBeVisible();
    expect(pos.orders).toHaveLength(1);
    expect(new Set(pos.payments.map((p) => p.orderId)).size).toBe(1);
  });

  test('the payment arrived after the window was closed: not charged again', async ({ page }) => {
    pos.pay = () => ({ status: 400, body: { error: 'declined' } });
    await payCash(page);
    await expect.poll(() => pos.payments.length).toBe(1);
    await closeCash(page);

    pos.orders[0].status = 'completed';
    pos.orders[0].paid = pos.orders[0].total;
    await payCash(page);
    await expect(page.getByText(/had already come through/)).toBeVisible();
    expect(pos.orders).toHaveLength(1);
    expect(pos.payments).toHaveLength(1);
  });

  test('cart changed after a declined payment: the new order replaces the first', async ({ page }) => {
    const accept = pos.pay;
    pos.pay = () => ({ status: 400, body: { error: 'declined' } });
    await payCash(page);
    await expect.poll(() => pos.payments.length).toBe(1);
    await closeCash(page);

    await addItem(page, SECOND);
    pos.pay = accept;
    await payCash(page);
    await expect.poll(() => pos.orders.length).toBe(2);
    expect(pos.orders[0].body.replaces_client_reference).toBeUndefined();
    expect(pos.orders[1].body.replaces_client_reference).toBe(pos.orders[0].body.client_reference);
    expect(pos.orders[1].body.client_reference).not.toBe(pos.orders[0].body.client_reference);
    await expect(page.getByText(/Order T00002 paid!/)).toBeVisible();
  });

  test('a payment that falls short asks for the balance on the same order', async ({ page }) => {
    pos.pay = (order, amount) => {
      order.paid += amount - 1;
      return pos.accepted(order);
    };
    await payCash(page);
    await expect(page.getByText(/Order #T00001 still owes .*1/)).toBeVisible();
    await expect(page.getByText(/Order T00001 paid!/)).toHaveCount(0);
    expect(pos.orders).toHaveLength(1);
  });

  test('the server prices the order higher: nothing is taken at the wrong amount', async ({ page }) => {
    pos.nextTotal = 999_999;
    await payCash(page);
    await expect(page.getByText(/Order #T00001 comes to .*999,999/)).toBeVisible();
    expect(pos.payments).toHaveLength(0);
  });

  test('a reload keeps the unpaid order with its cart', async ({ page }) => {
    const accept = pos.pay;
    pos.pay = () => ({ status: 400, body: { error: 'declined' } });
    await payCash(page);
    await expect.poll(() => pos.payments.length).toBe(1);
    await page.waitForTimeout(800); // the Sale tab saves itself after 400 ms

    page.on('dialog', (d) => void d.accept());
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('[data-testid="pos-tender-cash"]:visible').first()).toBeEnabled({ timeout: 30_000 });
    pos.pay = accept;
    await payCash(page);
    await expect.poll(() => pos.payments.length).toBe(2);
    expect(pos.orders).toHaveLength(1);
  });

  test('saving to Drafts after a declined payment does not add a second draft', async ({ page }) => {
    pos.pay = () => ({ status: 400, body: { error: 'declined' } });
    await payCash(page);
    await expect.poll(() => pos.payments.length).toBe(1);
    await closeCash(page);
    await page.getByRole('button', { name: /^Draft$/ }).locator('visible=true').first().click();
    await expect(page.getByText(/Sale saved to Drafts/)).toBeVisible();
    expect(pos.orders).toHaveLength(1);
  });
});
