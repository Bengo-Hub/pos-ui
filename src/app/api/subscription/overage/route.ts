import { NextRequest, NextResponse } from 'next/server';

// Server-to-server call — prefer the in-cluster Service DNS so this never
// leaves the cluster and round-trips through the public ingress/Cloudflare.
const PRICING_API =
  process.env.SUBSCRIPTION_BASE_URL ||
  process.env.NEXT_PUBLIC_SUBSCRIPTIONS_API_URL ||
  'https://pricingapi.codevertexafrica.com';

/**
 * Proxy the tenant's extra-usage (overage) opt-in switch + pending-overage view.
 * Anybody can call a route handler, so it adds no rights of its own: the caller's sign-in is
 * passed on and pricing-api decides. It lets an admin of the business change the switch and
 * answers everybody else with a 403 and the reason. The service key is never used here; until
 * 2 January 2027 it was, and the switch of any business could be changed without signing in.
 *
 *   GET  /api/subscription/overage?tenantId=<uuid>            → { allow_overage, pending_total_kes, breakdown }
 *   POST /api/subscription/overage?tenantId=<uuid> { enabled } → toggles allow_overage
 */
function upstreamHeaders(authorization: string, tenantId: string): HeadersInit {
  return { Authorization: authorization, 'X-Tenant-ID': tenantId, 'Content-Type': 'application/json' };
}

const notSignedIn = () => NextResponse.json({ error: 'sign in first' }, { status: 401 });

export async function GET(req: NextRequest) {
  const tenantId = req.nextUrl.searchParams.get('tenantId');
  if (!tenantId) return NextResponse.json({ error: 'tenantId required' }, { status: 400 });
  const authorization = req.headers.get('authorization');
  if (!authorization) return notSignedIn();

  try {
    const upstream = await fetch(`${PRICING_API}/api/v1/subscription/overage`, {
      headers: upstreamHeaders(authorization, tenantId),
      cache: 'no-store',
    });
    const data = await upstream.json().catch(() => null);
    return NextResponse.json(data, { status: upstream.status });
  } catch {
    return NextResponse.json(null, { status: 503 });
  }
}

export async function POST(req: NextRequest) {
  const tenantId = req.nextUrl.searchParams.get('tenantId');
  if (!tenantId) return NextResponse.json({ error: 'tenantId required' }, { status: 400 });
  const authorization = req.headers.get('authorization');
  if (!authorization) return notSignedIn();

  const body = await req.json().catch(() => ({}));
  const enabled = !!body?.enabled;
  const path = enabled ? 'enable' : 'disable';

  try {
    const upstream = await fetch(`${PRICING_API}/api/v1/subscription/overage/${path}`, {
      method: 'POST',
      headers: upstreamHeaders(authorization, tenantId),
    });
    const data = await upstream.json().catch(() => null);
    return NextResponse.json(data, { status: upstream.status });
  } catch {
    return NextResponse.json(null, { status: 503 });
  }
}
