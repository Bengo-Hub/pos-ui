import type { Page, Request, Route } from '@playwright/test';

const LIVE_API = process.env.POS_API_URL || 'https://posapi.codevertexafrica.com';
const BUILD_API = process.env.POS_UI_BUILD_API || LIVE_API;
/** Tells the login page which tenant it is on. It refuses calls from localhost, so it is proxied too. */
const SSO = process.env.SSO_URL || 'https://sso.codevertexafrica.com';

/** What the test answers a call with: a reply, a dropped connection, or nothing to let it through. */
export type Answer = { status: number; body: unknown } | 'drop' | undefined;

/**
 * Lets the test answer the calls it cares about. Reads it does not answer go to the demo tenant's
 * real server; every other write is refused and listed in blocked, so nothing is sold or stored.
 */
export async function fakeApi(page: Page, answer: (req: Request, path: string) => Answer): Promise<{ blocked: string[] }> {
  const blocked: string[] = [];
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

    const given = answer(req, path);
    if (given === 'drop') return route.abort('connectionfailed');
    if (given) return reply(given.status, given.body);

    const signIn = /\/(pin|auth|login|refresh|session)/i.test(path);
    if (req.method() !== 'GET' && !signIn) {
      blocked.push(`${req.method()} ${path}`);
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
  return { blocked };
}
