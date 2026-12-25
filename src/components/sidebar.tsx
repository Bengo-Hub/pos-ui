'use client';

import { useModuleAccess } from '@/hooks/use-module-access';
import { useSubscription } from '@/hooks/use-subscription';
import { usePermissions } from '@/hooks/usePermissions';
import { useHideProfit } from '@/hooks/useHideProfit';
import { usePOSSettings } from '@/hooks/usePOSSettings';
import { useOwnScope } from '@/lib/rbac/scope';
import { isPlatformOwner as checkPlatformOwner } from '@/lib/auth/permissions';
import { normalizeUseCase } from '@/lib/use-case-config';
import { useTenantBranding } from '@/providers/tenant-branding-provider';
import { useAuthStore } from '@/store/auth';
import { CalendarRange, Monitor, RefreshCw } from 'lucide-react';
import { useRecapNavBadge, useRecapSeason } from '@bengo-hub/shared-ui-lib/recap';
import Link from 'next/link';
import { useParams, usePathname } from 'next/navigation';
import { useTheme } from 'next-themes';
import { TenantAppSidebar } from '@bengo-hub/shared-ui-lib/tenant';
import type { AppSidebarGroup, AppSidebarIcon, AppSidebarItem } from '@bengo-hub/shared-ui-lib/navigation';
import { buildNavGroups, type NavItem, type NavGroup } from '@/lib/pos/nav-config';
import { P } from '@/lib/rbac/permissions';

/** Element id of the sidebar, for the header menu button's aria-controls. */
export const SIDEBAR_ID = 'app-sidebar';

interface SidebarProps {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  // collapsed hides the desktop sidebar entirely (the POS terminal defaults to this to give the
  // cart/product grid the full width). Mobile still uses the `open` drawer, unaffected by collapse.
  collapsed?: boolean;
}

/**
 * The shared tenant sidebar (shared-ui-lib TenantAppSidebar): the tenant logo, labelled foldable
 * groups from the nav config, the "Signed in as" card with dark mode and Sign out. All gating
 * (module, permission, role, outlet profile, tenant-hidden items) is applied here before the
 * groups are handed over; subscription-locked items stay navigable with the plan chip.
 */
export function Sidebar({ open = false, onOpenChange, collapsed = false }: SidebarProps) {
  const params = useParams();
  const pathname = usePathname();
  const orgSlug = params?.orgSlug as string;
  const { tenant } = useTenantBranding();
  const { resolvedTheme, setTheme } = useTheme();
  const recapSeason = useRecapSeason();
  const recapBadge = useRecapNavBadge('pos');
  const logout = useAuthStore((s) => s.logout);
  const user = useAuthStore((s) => s.user);
  const { hasModule, isSuperUser, isResolved, hiddenItems } = useModuleAccess();
  const { canAny, isSuperuser } = usePermissions();
  const { data: posSettings } = usePOSSettings();
  const { ownOnly: ownScope } = useOwnScope();
  const { hasFeature, isLoading: subLoading, info: subInfo } = useSubscription();
  // Platform-owner-only (device fleet, platform config, licensing). A tenant `admin` is
  // NOT a platform owner — only the is_platform_owner claim or the superuser role qualifies.
  const isPlatformOwner = checkPlatformOwner(user);

  // HQ users (admin/manager/superuser) can switch between outlets; everyone else is locked to their outlet.
  const userRoles = user?.roles ?? [];
  const isHQUser = isPlatformOwner || userRoles.some((r) => ['admin', 'pos_admin', 'manager', 'store_manager', 'superuser', 'super_admin'].includes(r));

  const outlet = useAuthStore((s) => s.outlet);
  // Normalize the raw use_case (which may be "hotel"/"bar"/"cafe"/"restaurant"/"salon"/"spa"…) onto a
  // canonical profile so role/use-case gating is consistent with useModuleAccess and never leaks the
  // wrong menus (e.g. a "hotel" outlet must behave like hospitality, not fall through to retail).
  const outletProfile = normalizeUseCase(outlet?.use_case ?? (user as any)?.outlet_use_case ?? '');
  const isServices = outletProfile === 'services';

  // ── Nav groups ────────────────────────────────────────────────────────────

  const isWaiter = !isHQUser && userRoles.includes('waiter');
  const hideProfit = useHideProfit();
  // The hospitality-cashier menu surface is now CONFIGURABLE per outlet (cashier_terminal_surface):
  // 'full_till' (default) shows the POS Terminal + Add Sale + Tables so a hospitality cashier can
  // ring sales AND settle bills; 'bills_only' hides those `cashierHospHidden` items so they work
  // from the Orders/Tables bill list only. Replaces the old hardcoded "hide for hospitality" rule.
  const terminalSurface = posSettings?.cashier_terminal_surface ?? 'full_till';
  const isCashierBillsOnly = !isHQUser && userRoles.includes('cashier') && terminalSurface === 'bills_only';
  // A "super waiter" (waiter/cashier granted pos.orders.view or manage — e.g. via the additive
  // floor_supervisor role) is elevated: they see the bill/sales surfaces that are otherwise hidden
  // from floor staff. Each such item still enforces its own permission below, so nothing leaks.
  const elevatedBills = canAny([P.ORDERS_VIEW, P.ORDERS_MANAGE]);
  // Own-only principals (view_own without full view — cashiers, plain waiters) see the sales menu
  // as "My Sales"/"My POS". Shared useOwnScope keeps this identical to the sales list + Tables +
  // server scoping (and honors the outlet's cashier_sales_visibility policy).
  const ownSalesOnly = ownScope && !isSuperUser && !isPlatformOwner;

  // Single source of truth for the nav — shared with the Modules settings tab so the "hide these
  // screens" toggles always match what renders. Gating (permission/role/profile/subscription/hidden)
  // is applied below.
  const navGroups: NavGroup[] = buildNavGroups(orgSlug);

  // ── Filter by module + permission; subscription features shown but locked ───

  // Collect which subFeature codes are locked (not unlocked by the current plan/tier).
  // Rules:
  //  - Platform owners / superusers bypass all gates (hasFeature already returns true for them).
  //  - Gate only once entitlements have loaded (subInfo resolved & not loading), so nothing is
  //    locked during the initial fetch.
  //  - hasFeature() delegates to the shared tier-aware isFeatureUnlocked: it unlocks a code that is
  //    granted OR at/below the tenant's tier (same family), AND fail-opens any code the remote
  //    feature catalog doesn't define — so a typo/un-seeded feature can never permanently hide a
  //    real capability. This replaced the old local FEATURE_CATALOG whitelist.
  const lockedFeatures = new Set<string>();
  if (!isPlatformOwner && !subLoading && subInfo !== undefined && subInfo !== null) {
    navGroups.forEach((g) =>
      g.items.forEach((item) => {
        if (item.subFeature && !hasFeature(item.subFeature)) {
          lockedFeatures.add(item.subFeature);
        }
      })
    );
  }

  const visibleGroups = navGroups
    .map((group) => ({
      ...group,
      items: group.items
        .filter((item) => {
          if (!hasModule(item.moduleKey)) return false;
          // Tenant admin hid this individual item (by href) via Settings → Modules. Platform owners /
          // superusers are EXEMPT (they see everything a tenant hid); the hide is tenant-scoped only.
          if (hiddenItems.has(item.href) && !isSuperUser && !isSuperuser && !isPlatformOwner) return false;
          // Hide items not relevant to this outlet's use case (e.g. retail back-office on hospitality).
          if (item.hideForProfiles?.includes(outletProfile)) return false;
          // Waiter role: normally only Tables + Shifts. A super-waiter (elevated with
          // pos.orders.view/manage) keeps the bill/sales surfaces — each still enforces its own
          // permission below, so this only un-hides what they're actually granted.
          if (isWaiter && !elevatedBills && item.waiterHidden) return false;
          // Profit-only pages (Profitability) vanish for users the outlet hides profit from.
          if (hideProfit && item.profitOnly) return false;
          // Hospitality cashier with the 'bills_only' terminal surface: hide the fast terminal /
          // add-sale items (they settle from Tables/Orders). 'full_till' (default) shows them.
          if (isCashierBillsOnly && item.cashierHospHidden) return false;
          // Services outlets sell through the adaptive /order terminal ("New Sale") — they also have
          // Appointments/Queue/Packages, but those surfaces have no checkout, so order entry must stay
          // available (previously hiding new_order/orders left services with no way to take payment).
          // Retail outlets now use the adaptive /order terminal (legacy /retail page retired).
          if (!item.permission) return true;
          if (isSuperuser || isSuperUser) return true;
          const perms = Array.isArray(item.permission) ? item.permission : [item.permission];
          return canAny(perms);
        })
        .map((item) => {
          // Services outlets: the terminal is the "New Sale" surface (matches the terminal title).
          if (isServices && item.href === '/order') {
            return { ...item, label: 'New Sale' };
          }
          // Waiters see their own shift page as "My Shifts".
          if (isWaiter && item.href === '/shifts') {
            return { ...item, label: 'My Shifts' };
          }
          // Own-only users (cashiers/waiters): the sales lists are scoped to THEIR sales, so the
          // menu reads "My Sales"/"My POS" instead of "All Sales"/"POS Sales" (QA req 6).
          if (ownSalesOnly && item.href === '/sell/all-sales') {
            return { ...item, label: 'My Sales' };
          }
          if (ownSalesOnly && item.href === '/sell/pos-sales') {
            return { ...item, label: 'My POS' };
          }
          return item;
        }),
    }))
    .filter((g) => g.items.length > 0);

  // ── Shared sidebar groups ─────────────────────────────────────────────────

  const toItem = (item: NavItem): AppSidebarItem => {
    const external = item.href.startsWith('http://') || item.href.startsWith('https://');
    // Subscription-locked items stay navigable: they open the real page, which shows its own
    // upgrade blocker. The plan chip (the item's hand-typed tier, e.g. "Pro") is only a hint.
    const locked = !!item.subFeature && lockedFeatures.has(item.subFeature);
    return {
      key: item.href + item.label,
      href: external ? item.href : `/${orgSlug}${item.href}`,
      label: item.label,
      icon: item.icon as AppSidebarIcon,
      exact: item.href === '/dashboard',
      badge: locked ? (item.subPlan ?? 'Pro') : undefined,
      title: locked ? `${item.label} (upgrade to ${item.subPlan ?? 'Pro'})` : undefined,
    };
  };

  const groups: AppSidebarGroup[] = visibleGroups.map((group) => ({
    key: group.label,
    label: group.label,
    // Collapsed-by-default groups still open when they hold the active route (AppSidebar rule).
    defaultOpen: !group.defaultCollapsed,
    items: group.items.map(toItem),
  }));
  // Year in Review for the season: second in the first group, "New" until opened. Every staff
  // member has a year (managers the business's, the rest their own), so no permission gate;
  // off season the Reports page links it.
  if (recapSeason && groups.length > 0) {
    groups[0] = {
      ...groups[0],
      items: [
        ...groups[0].items.slice(0, 1),
        {
          key: 'year-in-review',
          href: `/${orgSlug}/reports/year-in-review`,
          label: 'Year in Review',
          icon: CalendarRange as AppSidebarIcon,
          badge: recapBadge,
        },
        ...groups[0].items.slice(1),
      ],
    };
  }
  // Platform section for platform owners; all its tabs are inside the page. Sync Monitor is a
  // platform diagnostics surface (the page itself also guards on platform owner).
  groups.push({
    key: 'platform',
    label: 'Platform',
    hidden: !isPlatformOwner,
    items: [
      toItem({ label: 'Platform', icon: Monitor, href: '/platform', moduleKey: 'platform' }),
      toItem({ label: 'Sync Monitor', icon: RefreshCw, href: '/sync-monitor', moduleKey: 'platform' }),
    ],
  });

  // ── User display ──────────────────────────────────────────────────────────

  const displayName = user?.fullName || tenant?.name || orgSlug;
  const primaryRole = (user?.roles ?? [])[0];
  const roleLabel =
    primaryRole === 'admin' || primaryRole === 'pos_admin' ? 'Admin'
    : primaryRole === 'manager' || primaryRole === 'store_manager' ? 'Manager'
    : primaryRole
      ? primaryRole.charAt(0).toUpperCase() + primaryRole.slice(1)
      : 'Staff';

  return (
    <TenantAppSidebar
      id={SIDEBAR_ID}
      appName="POS"
      serviceKey="pos"
      brand={{ href: `/${orgSlug}/dashboard`, badge: isPlatformOwner ? 'Platform' : undefined }}
      groups={groups}
      pathname={pathname}
      // Skeleton while the outlet use case resolves, so the wrong modules never flash.
      loading={!isResolved && !isSuperUser}
      LinkComponent={Link}
      user={user ? { name: displayName, email: user.email, subtitle: roleLabel } : null}
      onSignOut={() => void logout()}
      theme={{ isDark: resolvedTheme === 'dark', onToggle: () => setTheme(resolvedTheme === 'dark' ? 'light' : 'dark') }}
      mobileOpen={open}
      onMobileOpenChange={onOpenChange}
      // Desktop hide (the POS terminal defaults to it): drop out of the flex row entirely.
      className={collapsed ? 'lg:hidden' : ''}
    />
  );
}

