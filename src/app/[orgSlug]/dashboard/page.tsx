'use client';

import { useModuleAccess } from '@/hooks/use-module-access';
import { usePOSGateways } from '@/hooks/use-pos-gateways';
import { useOutletServiceProfile } from '@/hooks/useServiceJobs';
import { JobsDashboard } from '@/components/dashboard/jobs-dashboard';
import { useAuthStore } from '@/store/auth';
import { useParams } from 'next/navigation';
import { AnnouncementBanner } from '@bengo-hub/shared-ui-lib/announcements';
import { RecapLauncher, asRecap, recapBrandFromTenant } from '@bengo-hub/shared-ui-lib/recap';
import { useMemo } from 'react';
import { useRecapLauncher } from '@/hooks/use-recap';
import { useTenantBranding } from '@/providers/tenant-branding-provider';
import {
  AdminDashboard,
  BarDashboard,
  CashierDashboard,
  HospitalityDashboard,
  KitchenDashboard,
  QuickServiceDashboard,
  ReceptionistDashboard,
  RetailDashboard,
  ServicesDashboard,
  WaiterDashboard,
} from '@/components/dashboard/role-dashboards';
import { ServiceStaffDashboard } from '@/components/dashboard/front-desk-dashboard';

function hasRole(roles: string[], ...check: string[]): boolean {
  return check.some((r) => roles.includes(r));
}

export default function DashboardPage() {
  const { orgSlug } = useParams<{ orgSlug: string }>();
  const user = useAuthStore((s) => s.user);
  const { isSuperUser } = useModuleAccess();
  const roles = user?.roles ?? [];

  const primaryRole =
    isSuperUser || hasRole(roles, 'admin', 'pos_admin', 'superuser', 'super_admin')
      ? 'admin'
      : hasRole(roles, 'store_manager', 'manager')
      ? 'manager'
      : hasRole(roles, 'receptionist')
      ? 'receptionist'
      : hasRole(roles, 'cashier')
      ? 'cashier'
      : hasRole(roles, 'waiter')
      ? 'waiter'
      : hasRole(roles, 'kitchen')
      ? 'kitchen'
      : hasRole(roles, 'bar')
      ? 'bar'
      : hasRole(roles, 'technician', 'stylist', 'therapist')
      ? 'specialist'
      : 'cashier';

  // payhero_active picks the "how to use it" text of a PayHero announcement over "how to ask for
  // it"; undefined until treasury answers, so the banner never flashes the wrong one. Same cached
  // query the till uses.
  const gateways = usePOSGateways();
  const payheroActive = gateways.isPlaceholderData ? (gateways.isError ? false : undefined) : !!gateways.data?.payhero;

  return (
    <>
      {/* Platform "what's new" banners (PayHero and later updates); admin-only ones for admins. */}
      <AnnouncementBanner
        service="pos"
        orgSlug={orgSlug}
        viewerKey={user?.id || user?.email}
        isAdmin={primaryRole === 'admin'}
        flags={{ payhero_active: payheroActive }}
        className="mx-4 mt-4 sm:mx-6 sm:mt-6"
      />
      {/* Year in Review banner in season (pos-api decides the dates): the business year for
          managers, the staff member's own year for everyone else. */}
      <YearInReviewBanner orgSlug={orgSlug} />
      <RoleDashboard primaryRole={primaryRole} orgSlug={orgSlug} />
    </>
  );
}

function YearInReviewBanner({ orgSlug }: { orgSlug: string }) {
  const launcher = useRecapLauncher();
  const { tenant } = useTenantBranding();
  const brand = useMemo(() => recapBrandFromTenant(tenant), [tenant]);
  return (
    <RecapLauncher
      recap={asRecap(launcher.data)}
      brand={brand}
      appKey="pos"
      href={`/${orgSlug}/reports/year-in-review`}
      className="mx-4 mt-4 sm:mx-6"
    />
  );
}

function RoleDashboard({ primaryRole, orgSlug }: { primaryRole: string; orgSlug: string }) {
  const { isServices, isRetail, isQuickService, isHospitality, hotelModuleEnabled } = useModuleAccess();
  const serviceProfile = useOutletServiceProfile();
  switch (primaryRole) {
    case 'admin':
    case 'manager':
      // A job-workflow services outlet (printing, garage, laundry) runs on its job book.
      if (isServices)     return serviceProfile.isJobWorkflow ? <JobsDashboard orgSlug={orgSlug} /> : <ServicesDashboard orgSlug={orgSlug} />;
      if (isRetail)       return <RetailDashboard orgSlug={orgSlug} />;
      if (isQuickService) return <QuickServiceDashboard orgSlug={orgSlug} />;
      // Room/accommodation KPIs only belong on the main dashboard once this outlet actually runs
      // the hotel module — a hospitality outlet that's restaurant/bar/cafe-only (hotel module never
      // turned on) gets the generic overview instead, same as any other non-accommodation business.
      // If the hotel module is later enabled, the main dashboard automatically upgrades to the
      // combined accommodation + F&B overview — the room-only "Hotel Overview" screen (its own
      // status/quick-links page) lives at /hotel regardless, gated by the hotel module itself.
      if (isHospitality && hotelModuleEnabled) return <HospitalityDashboard orgSlug={orgSlug} />;
      return <AdminDashboard orgSlug={orgSlug} />;
    // Front-of-house and floor roles exist on more than one kind of outlet; each dashboard below
    // shows only what this outlet's use case and modules run (no hotel rooms on a print shop).
    case 'receptionist':
      return <ReceptionistDashboard orgSlug={orgSlug} />;
    case 'specialist':
      return <ServiceStaffDashboard orgSlug={orgSlug} />;
    case 'cashier':
      return <CashierDashboard orgSlug={orgSlug} />;
    case 'waiter':
      return <WaiterDashboard orgSlug={orgSlug} />;
    case 'kitchen':
      return <KitchenDashboard orgSlug={orgSlug} />;
    case 'bar':
      return <BarDashboard orgSlug={orgSlug} />;
    default:
      return <CashierDashboard orgSlug={orgSlug} />;
  }
}
