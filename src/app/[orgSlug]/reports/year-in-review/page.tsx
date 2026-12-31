'use client';

import { useMemo, useState } from 'react';
import { toast } from 'sonner';
import { RecapPanel, asRecap, isRecapComputing, recapBrandFromTenant } from '@bengo-hub/shared-ui-lib/recap';
import { ModuleGate } from '@/components/auth/module-gate';
import { ModuleUnavailablePage } from '@/components/auth/module-unavailable';
import { useEffectiveOutletID } from '@/hooks/usePOS';
import { useMyRecap, useRecap, useRefreshRecap } from '@/hooks/use-recap';
import type { RecapScope } from '@/lib/api/recap';
import { apiErrorMessage } from '@/lib/api/error-message';
import { useTenantBranding } from '@/providers/tenant-branding-provider';
import { todayISO } from '@/lib/user-timezone';
import { cn } from '@/lib/utils';

type Tab = RecapScope | 'staff';

/** The last three recap years, newest first. The service says which ones are open. */
function recentYears(today = todayISO()): number[] {
  const y = Number(today.slice(0, 4));
  return [y, y - 1, y - 2];
}

export default function YearInReviewPage() {
  return (
    <ModuleGate moduleKey="reports" fallback={<ModuleUnavailablePage moduleKey="reports" />}>
      <YearInReview />
    </ModuleGate>
  );
}

function YearInReview() {
  const years = useMemo(() => recentYears(), []);
  const [year, setYear] = useState(years[0]);
  const [tab, setTab] = useState<Tab>('business');
  const outletId = useEffectiveOutletID() || undefined;
  const { tenant } = useTenantBranding();
  const brand = useMemo(() => recapBrandFromTenant(tenant), [tenant]);

  const business = useRecap(year, tab === 'outlet' ? 'outlet' : 'business', outletId, tab !== 'staff');
  const mine = useMyRecap(year, tab === 'staff');
  const q = tab === 'staff' ? mine : business;
  const refresh = useRefreshRecap();

  const onRefresh = () =>
    refresh.mutate(
      { year, scope: tab, outlet_id: tab === 'outlet' ? outletId : undefined },
      {
        onError: async (err) => toast.error(await apiErrorMessage(err, 'The year in review could not be refreshed.')),
      },
    );

  const tabs: { key: Tab; label: string; hidden?: boolean }[] = [
    { key: 'business', label: 'Business' },
    { key: 'outlet', label: 'This outlet', hidden: !outletId },
    { key: 'staff', label: 'My year' },
  ];

  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-3 p-4 sm:p-6">
      {/* The panel's hero carries the title; this row only picks whose year it shows. */}
      <div role="tablist" aria-label="Recap view" className="flex flex-wrap gap-2">
        {tabs
          .filter((t) => !t.hidden)
          .map((t) => (
            <button
              key={t.key}
              type="button"
              role="tab"
              aria-selected={tab === t.key}
              onClick={() => setTab(t.key)}
              className={cn(
                'rounded-xl px-4 py-2 text-sm font-medium transition-colors',
                tab === t.key ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground hover:bg-muted/80',
              )}
            >
              {t.label}
            </button>
          ))}
      </div>
      <RecapPanel
        appKey="pos"
        recap={asRecap(q.data)}
        brand={brand}
        loading={q.isLoading || isRecapComputing(q.data)}
        error={q.isError ? q.error : undefined}
        onRetry={() => q.refetch()}
        onRefresh={onRefresh}
        refreshing={refresh.isPending}
        years={years}
        year={year}
        onYearChange={setYear}
      />
    </div>
  );
}
