/**
 * Subscription information fetched lazily after login.
 * Used for UI-level feature gating (banners, lock icons, upgrade modals).
 * Login is NEVER blocked by subscription state — backend enforces on mutations.
 */

import { apiClient } from '@/lib/api/client';

export interface SubscriptionInfo {
  status: string;
  planCode: string;
  planName: string;
  /** Tier rank of the resolved plan (1=Starter,2=Growth,3=Professional). Powers tier-aware gating. */
  tierOrder?: number;
  features: string[];
  limits: Record<string, number>;
  trialEndsAt?: string;
  currentPeriodEnd?: string;
  /** product_code of every currently-active per-product subscription line — drives which
   *  apps the shared-ui-lib app-switcher shows (see useVisibleServices' activeServiceTags). */
  activeProducts?: string[];
  /** Service tags the plan covers (subscriptions active_service_tags). The app-switcher marks every
   *  other service "Not in your plan". Undefined while unknown, which shows all services. */
  activeServiceTags?: string[];
}

/**
 * Fetches full subscription info for a tenant via the local proxy at /api/subscription.
 * The proxy uses INTERNAL_SERVICE_KEY (server-side only) to call the pricing-api S2S
 * endpoint — the browser never sends the service key directly.
 * Returns null on any error (CORS, network, timeout) — fail open.
 */
export async function fetchSubscriptionInfo(
  tenantId: string,
  _tenantSlug: string,
  _accessToken: string,
): Promise<SubscriptionInfo | null> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);

    const resp = await fetch(`/api/subscription?tenantId=${encodeURIComponent(tenantId)}`, {
      signal: controller.signal,
    });

    clearTimeout(timeout);

    if (!resp.ok) return null;

    const data = await resp.json();
    if (!data) return null;

    const sub = data?.subscription ?? data;

    return {
      status: (sub.status ?? "none").toLowerCase(),
      planCode: sub.plan_code ?? sub.planCode ?? "",
      planName: sub.plan_name ?? sub.planName ?? "",
      tierOrder: sub.tier_order ?? sub.tierOrder,
      features: sub.features ?? [],
      limits: sub.limits ?? {},
      trialEndsAt: sub.trial_ends_at ?? sub.trialEndsAt,
      currentPeriodEnd: sub.current_period_end ?? sub.currentPeriodEnd,
      activeProducts: sub.active_products ?? sub.activeProducts ?? [],
      activeServiceTags: sub.active_service_tags ?? sub.activeServiceTags,
    };
  } catch {
    return null;
  }
}

export interface OverageStatus {
  allowOverage: boolean;
  pendingTotalKes: number;
  breakdown: Array<{
    metric_type: string;
    period_date: string;
    units_over: number;
    plan_limit: number;
    unit_price_kes: number;
    total_charge_kes: number;
  }>;
}

const NEEDS_ADMIN = 'Only an admin of the business can change this. Ask an admin to sign in with their own account.';

/** The person's own sign-in: pricing-api decides with it who may see and change extra usage. */
function signIn(): Record<string, string> {
  const token = apiClient.getAccessToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/** Reads the tenant's extra-usage opt-in flag + pending overage via the local proxy. Null when it
 *  cannot be read, for example on a till that was opened with a PIN. */
export async function fetchOverageStatus(tenantId: string): Promise<OverageStatus | null> {
  try {
    const resp = await fetch(`/api/subscription/overage?tenantId=${encodeURIComponent(tenantId)}`, {
      cache: "no-store",
      headers: signIn(),
    });
    if (!resp.ok) return null;
    const data = await resp.json();
    if (!data) return null;
    return {
      allowOverage: !!data.allow_overage,
      pendingTotalKes: Number(data.pending_total_kes) || 0,
      breakdown: data.breakdown ?? [],
    };
  } catch {
    return null;
  }
}

/** Enables/disables pay-as-you-go extra usage for the tenant. `reason` says why it was refused. */
export async function setOverageEnabled(tenantId: string, enabled: boolean): Promise<{ ok: boolean; reason?: string }> {
  try {
    const resp = await fetch(`/api/subscription/overage?tenantId=${encodeURIComponent(tenantId)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...signIn() },
      body: JSON.stringify({ enabled }),
    });
    if (resp.ok) return { ok: true };
    return { ok: false, reason: resp.status === 401 || resp.status === 403 ? NEEDS_ADMIN : undefined };
  } catch {
    return { ok: false };
  }
}
