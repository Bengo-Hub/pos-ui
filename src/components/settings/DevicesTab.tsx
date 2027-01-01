'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Monitor } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { useAuthStore } from '@/store/auth';
import { useTenantId } from '@/hooks/useTenantId';
import { apiClient } from '@/lib/api/client';
import { Badge, Button, Card, CardContent, CardHeader } from '@/components/ui/base';
import { KindIcon } from '@/components/ui/kind-icon';
import { Toggle } from '@/components/settings/shared';
import { cn } from '@/lib/utils';
import { browserLabel, deviceLabel, kindLabel, shortClientId, type DeviceClient } from '@/lib/client-trail';
import { DEVICE_NAME_MAX, getDeviceName, setDeviceName } from '@/lib/device-identity';
import { useDeviceIdentity } from '@/hooks/use-device-identity';
import { useSubscription } from '@/hooks/use-subscription';
import { usePermissions, P } from '@/hooks/usePermissions';
import { apiErrorMessage } from '@/lib/api/error-message';
import { getActiveTimeZone } from '@/lib/user-timezone';

interface POSDevice {
  id: string;
  device_code: string;
  device_type: string;
  status: string;
  outlet_name?: string;
  last_seen_at?: string | null;
  registered_at: string;
  clients?: DeviceClient[];
}

function relativeTime(isoString?: string | null): string {
  if (!isoString) return '—';
  const diff = Date.now() - new Date(isoString).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return new Date(isoString).toLocaleDateString(undefined, { timeZone: getActiveTimeZone() });
}

const statusVariant = (s: string) =>
  s === 'active' ? 'success' : s === 'pending' ? 'warning' : 'outline';

const inputClass = 'bg-accent/10 border border-border rounded-lg py-2 px-3 text-sm focus:ring-1 focus:ring-primary outline-none w-full';

/** Names the browser this page is open in; the name goes out with every request (device-identity). */
function ThisDeviceCard() {
  const { clientId, name: saved, kind } = useDeviceIdentity();
  // null = untouched, so the field shows the saved name until the user types.
  const [draft, setDraft] = useState<string | null>(null);
  const name = draft ?? saved;

  const save = () => {
    setDeviceName(name);
    setDraft(null);
    const clean = getDeviceName() ?? '';
    toast.success(clean ? `This device is now "${clean}"` : 'Device name cleared');
  };

  return (
    <Card>
      <CardHeader>
        <span className="font-bold text-sm flex items-center gap-2">
          <KindIcon kind={kind === 'phone' ? 'mobile' : kind === 'tablet' ? 'tablet' : 'desktop'} className="h-4 w-4 text-primary" /> This device
        </span>
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-xs text-muted-foreground">
          Give this {kind} a name so the audit trail, sales and shift reports show where each action came from.
          It is stored on this browser only and sent with every request.
        </p>
        <div className="flex flex-col sm:flex-row gap-2">
          <input
            className={inputClass}
            value={name}
            maxLength={DEVICE_NAME_MAX}
            placeholder={kind === 'phone' ? "e.g. Titus's iPhone" : kind === 'tablet' ? 'e.g. Bar tablet' : 'e.g. Front counter PC'}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') save(); }}
          />
          <Button size="sm" className="gap-2 shrink-0" onClick={save} disabled={name.trim() === saved}>
            <Check className="h-4 w-4" /> Save name
          </Button>
        </div>
        {clientId && <p className="text-[11px] text-muted-foreground font-mono">Browser ID {shortClientId(clientId)}</p>}
      </CardContent>
    </Card>
  );
}

/** Marks a browser as one of the outlet's own tills (companies with ERP only). */
function useOwnTillMark(tenantID: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ deviceId, key, atOutlet }: { deviceId: string; key: string; atOutlet: boolean }) =>
      apiClient.put(`/api/v1/${tenantID}/pos/devices/${deviceId}/clients/${encodeURIComponent(key)}`, { at_outlet: atOutlet }),
    onSuccess: (_, { atOutlet }) => {
      toast.success(atOutlet ? 'Marked as a till of this outlet' : 'No longer a till of this outlet');
      void qc.invalidateQueries({ queryKey: ['pos-devices', tenantID] });
    },
    onError: async (e) => toast.error(await apiErrorMessage(e, 'Failed to save')),
  });
}

interface OwnTillSwitch {
  saving: boolean;
  onChange: (atOutlet: boolean) => void;
}

function ClientRow({ c, isThis, ownTill }: { c: DeviceClient; isThis: boolean; ownTill?: OwnTillSwitch }) {
  return (
    <li className="flex items-start gap-3 py-2">
      <KindIcon kind={c.device_kind} className="h-4 w-4 mt-0.5 text-muted-foreground shrink-0" />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-sm font-medium truncate">{deviceLabel(c) || 'Unknown device'}</span>
          {isThis && <Badge variant="success">This device</Badge>}
          {c.at_outlet && <Badge variant="outline">Outlet till</Badge>}
        </div>
        <p className="text-xs text-muted-foreground truncate">
          {[c.device_name ? `${kindLabel(c.device_kind)} · ${browserLabel(c)}` : null, c.ip ? `IP ${c.ip}` : null]
            .filter(Boolean).join(' · ')}
        </p>
        <p className="text-[11px] text-muted-foreground">
          {c.last_seen_at ? `Last sign-in ${relativeTime(c.last_seen_at)}` : 'Not signed in with a PIN yet'}{c.last_user_name ? ` by ${c.last_user_name}` : ''}
          {c.first_seen_at ? ` · first seen ${new Date(c.first_seen_at).toLocaleDateString(undefined, { timeZone: getActiveTimeZone() })}` : ''}
        </p>
      </div>
      {ownTill && (
        <label className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
          <span>Stays at the outlet</span>
          <Toggle checked={!!c.at_outlet} disabled={ownTill.saving} onChange={ownTill.onChange} />
        </label>
      )}
    </li>
  );
}

/**
 * DevicesTab lists the POS devices linked to the outlet and, under each, the browsers (phones,
 * tablets, PCs) that have signed in on it.
 *
 * Every browser at an outlet shares the outlet's one auto-provisioned "web terminal" device (it
 * is created when a staff member first opens a shift), so there is no create/delete UI here.
 * This component is shared by the platform-admin page and the tenant settings page.
 */
export function DevicesTab() {
  const user = useAuthStore((s) => s.user);
  const tenantID = useTenantId() ?? '';
  const { clientId: thisClient, name: thisName, kind: thisKind } = useDeviceIdentity();
  const { can } = usePermissions();
  const { activeServiceTags } = useSubscription();
  // Without ERP a shift clocks nobody in, so there is nothing to mark.
  const clocksIn = !activeServiceTags || activeServiceTags.includes('erp');
  const canMark = clocksIn && (can(P.CONFIG_CHANGE) || can(P.CONFIG_MANAGE));
  const mark = useOwnTillMark(tenantID);

  const { data, isLoading, refetch, isFetching } = useQuery<{ data: POSDevice[]; total: number }>({
    queryKey: ['pos-devices', tenantID],
    queryFn: () => apiClient.get(`/api/v1/${tenantID}/pos/devices`),
    enabled: !!tenantID,
    staleTime: 30_000,
  });

  const devices = data?.data ?? [];

  return (
    <div className="space-y-6">
      <ThisDeviceCard />

      {clocksIn && (
        <div className="rounded-xl border border-border bg-accent/10 px-4 py-3 text-sm">
          <p className="font-semibold">Clocking in with a shift</p>
          <p className="mt-1 text-xs text-muted-foreground">
            Starting a shift clocks a person in, and ending it clocks them out, only on a till marked &quot;Stays at the outlet&quot; or inside the
            workplace area drawn in the ERP (Attendance, Work sites). Mark the tills that never leave the outlet. Leave phones unmarked.
          </p>
        </div>
      )}

      <div className="flex items-center justify-between">
        <p className="text-sm text-muted-foreground">
          {isLoading ? '…' : `${devices.length} device${devices.length !== 1 ? 's' : ''} linked`}
        </p>
        <Button size="sm" variant="outline" className="gap-2" onClick={() => refetch()} disabled={isFetching}>
          {isFetching ? 'Refreshing…' : 'Refresh'}
        </Button>
      </div>

      {isLoading ? (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {[0, 1].map((i) => (
            <Card key={i}><CardContent className="p-5"><div className="h-14 animate-pulse rounded-lg bg-accent/20" /></CardContent></Card>
          ))}
        </div>
      ) : devices.length === 0 ? (
        <div className="py-16 text-center text-muted-foreground border-2 border-dashed border-border rounded-2xl">
          <Monitor className="h-10 w-10 mx-auto mb-3 opacity-30" />
          <p className="text-sm font-medium">No devices linked yet.</p>
          <p className="text-xs mt-1">Devices are auto-provisioned when a staff member first opens a shift on a terminal.</p>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {devices.map((device) => {
            const listed = device.clients ?? [];
            // The browser in front of the manager can be marked before its first PIN sign-in.
            const addThis = canMark && device.device_type === 'web_terminal' && !!thisClient && !listed.some((c) => c.client_id === thisClient);
            const clients: DeviceClient[] = addThis
              ? [{ key: thisClient, client_id: thisClient, device_name: thisName || undefined, device_kind: thisKind === 'phone' ? 'mobile' : thisKind === 'tablet' ? 'tablet' : 'desktop' }, ...listed]
              : listed;
            return (
              <Card key={device.id} className="hover:border-primary/30 transition-all">
                <CardContent className="p-5">
                  <div className="flex items-start gap-4">
                    <div className={cn(
                      'h-12 w-12 rounded-xl flex items-center justify-center border border-border shrink-0',
                      device.status === 'active'  ? 'bg-green-500/10 text-green-500' :
                      device.status === 'pending' ? 'bg-amber-500/10 text-amber-500' :
                                                    'bg-accent/30 text-muted-foreground'
                    )}>
                      <KindIcon kind={device.device_type} className="h-6 w-6" />
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center justify-between gap-2">
                        <h4 className="font-bold text-sm font-mono truncate">{device.device_code}</h4>
                        <Badge variant={statusVariant(device.status)}>{device.status}</Badge>
                      </div>
                      <p className="text-xs text-muted-foreground capitalize mt-1">{device.device_type.replace('_', ' ')}</p>
                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 mt-2 text-xs text-muted-foreground">
                        {device.outlet_name && <span>{device.outlet_name}</span>}
                        <span>Last seen: {relativeTime(device.last_seen_at)}</span>
                      </div>
                    </div>
                  </div>
                  <div className="mt-4 border-t border-border pt-3">
                    <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                      Browsers signed in here ({listed.length})
                    </p>
                    {clients.length === 0 ? (
                      <p className="text-xs text-muted-foreground mt-2">None recorded yet. Browsers appear here after their next PIN sign-in.</p>
                    ) : (
                      <ul className="divide-y divide-border">
                        {clients.map((c) => (
                          <ClientRow
                            key={c.key}
                            c={c}
                            isThis={!!thisClient && c.client_id === thisClient}
                            ownTill={canMark && c.client_id ? { saving: mark.isPending, onChange: (atOutlet) => mark.mutate({ deviceId: device.id, key: c.key, atOutlet }) } : undefined}
                          />
                        ))}
                      </ul>
                    )}
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}
