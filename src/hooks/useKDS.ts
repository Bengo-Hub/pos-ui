'use client';

import { apiClient } from '@/lib/api/client';
import type { JobHeader } from '@/lib/api/service-jobs';
import { useTenantId } from '@/hooks/useTenantId';
import { keepPreviousData, useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { withDishes, type KDSChannel } from '@/lib/kds/board';
import { useEffectiveOutletID } from '@/hooks/usePOS';
import { useKDSSocketOpen } from '@/lib/kds/kds-live';
import { usePOSSettings } from '@/hooks/usePOSSettings';

function useTenantID() {
  return useTenantId() ?? '';
}

function basePath(tenantID: string) {
  return `/api/v1/${tenantID}/pos/kds`;
}

// ─── Types ───────────────────────────────────────────────────────────────────

export type KDSTicketStatus = 'pending' | 'in_progress' | 'ready' | 'served' | 'voided';

export type OrderSource = 'pos' | 'online';

export type KDSStationType = 'kitchen' | 'bar' | 'cold' | 'expo' | 'all';

export interface KDSStation {
  id: string;
  name: string;
  station_type: KDSStationType;
  sort_order: number;
  is_active: boolean;
  category_filter: string[];
  /** Categories this station effectively owns (pos-api kdsroute): its filter entries plus every
   *  sub-category inheriting from them. Empty when inactive or the category tree is unavailable;
   *  the print router then matches on category_filter alone. */
  category_routes?: string[];
  /** Filter entries matching no current inventory category (renamed or deleted). */
  stale_filters?: string[];
}

/** Per-outlet routing summary returned with the station list. */
export interface KDSRoutingSummary {
  outlet_id: string;
  /** Categories no station claims; they fall to fallback_station_id. */
  unclaimed_categories: string[];
  fallback_station_id?: string;
  /** False when inventory's category tree could not be loaded (coverage then unknown). */
  tree_loaded: boolean;
}

export interface KDSStationsResponse {
  data: KDSStation[];
  total?: number;
  routing?: KDSRoutingSummary[];
}

export interface KDSTicketItem {
  line_id: string;
  sku: string;
  name: string;
  /** pos-api stores `quantity`; `qty` is kept for older tickets/clients. */
  quantity?: number;
  qty?: number;
  /** The chosen options, one line per kind ("Wet fry", "With: Chips", "No: Onions"), and the note. */
  modifiers?: string[];
  notes?: string;
  kds_status?: string;
  /** Services job lines: the spec sheet captured at reception (size, material, vehicle reg...). */
  job_specs?: Record<string, string>;
}

export interface KDSTicket {
  id: string;
  order_id: string;
  order_number: string;
  station_id: string;
  status: KDSTicketStatus;
  /** Source of the order: 'pos' for in-restaurant, 'online' for ordering-backend orders */
  order_source?: OrderSource;
  /** How the order reaches the customer (pos-api orderchannel); the board groups on this only. */
  channel?: KDSChannel;
  /** Route label: "Table 5", "Room 204", "Online delivery for Fri 18:30". */
  order_label?: string;
  /** POS order subtype stored on the ticket. */
  order_subtype?: string;
  table_reference?: string;
  /** Customer name for takeaway, delivery and online orders (the counter calls them by name). */
  customer_name?: string;
  /** Customer notes for the whole order (online orders). */
  order_notes?: string;
  /** Services job orders: customer, payment position and the job header (stage, due, brief, attachments). */
  job?: {
    customer_name?: string;
    customer_phone?: string;
    total_amount: number;
    paid_total: number;
    details?: JobHeader;
  };
  items: KDSTicketItem[];
  received_at: string;
  started_at?: string;
  completed_at?: string;
  priority: number;
}

// ─── Stations ────────────────────────────────────────────────────────────────

export interface CreateKDSStationInput {
  outlet_id: string;
  name: string;
  station_type?: KDSStationType;
  category_filter?: string[];
  sort_order?: number;
}

export interface UpdateKDSStationInput {
  name?: string;
  station_type?: KDSStationType;
  category_filter?: string[];
  sort_order?: number;
  is_active?: boolean;
}

/** Active stations only (for KDS display). */
// `enabled` lets callers skip the fetch entirely when the outlet's use-case/plan can never satisfy
// the backend's RequireUseCase("hospitality","quick_service","services") gate (e.g. a retail
// outlet) — calling it anyway is a guaranteed 403, and every failed attempt independently fires the
// app's subscription-403 toast, not just the first. Stations are NOT plan-gated (only the live
// display routes need the "kds" feature), so never pass hasFeature('kds') here.
// pos-api serves /kds/stations only to hospitality, quick_service and services outlets with KDS
// switched on (RequireUseCase + RequireKDSEnabled); anywhere else it answers 403. Not plan-gated.
const KDS_USE_CASES = new Set(['hospitality', 'quick_service', 'services']);

export function useKDSStations(enabled = true) {
  const tenantID = useTenantID();
  const { data: settings, isSuccess: settingsReady } = usePOSSettings();
  const outletCanRoute = settingsReady && KDS_USE_CASES.has(settings?.use_case ?? '') && settings?.enable_kds !== false;
  return useQuery({
    queryKey: ['kds-stations', tenantID],
    queryFn: () =>
      apiClient.get<KDSStationsResponse>(`${basePath(tenantID)}/stations`),
    enabled: !!tenantID && enabled && outletCanRoute,
    staleTime: 60_000,
  });
}

/** All stations including inactive — used by the settings/management UI. */
export function useAllKDSStations() {
  const tenantID = useTenantID();
  return useQuery({
    queryKey: ['kds-stations-all', tenantID],
    queryFn: () =>
      apiClient.get<KDSStationsResponse>(`${basePath(tenantID)}/stations`, { all: 'true' }),
    enabled: !!tenantID,
    staleTime: 30_000,
  });
}

export function useCreateKDSStation() {
  const tenantID = useTenantID();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateKDSStationInput) =>
      apiClient.post<KDSStation>(`${basePath(tenantID)}/stations`, input),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['kds-stations'] });
      qc.invalidateQueries({ queryKey: ['kds-stations-all'] });
    },
  });
}

export function useUpdateKDSStation() {
  const tenantID = useTenantID();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ stationID, input }: { stationID: string; input: UpdateKDSStationInput }) =>
      apiClient.put<KDSStation>(`${basePath(tenantID)}/stations/${stationID}`, input),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['kds-stations'] });
      qc.invalidateQueries({ queryKey: ['kds-stations-all'] });
    },
  });
}

export function useDeleteKDSStation() {
  const tenantID = useTenantID();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (stationID: string) =>
      apiClient.delete(`${basePath(tenantID)}/stations/${stationID}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['kds-stations'] });
      qc.invalidateQueries({ queryKey: ['kds-stations-all'] });
    },
  });
}

// ─── Item → Station assignment ────────────────────────────────────────────────
// The priority-1 explicit routing override (POSCatalogOverride.kds_station_id) — wins over both
// category matching and the hot-beverage guess in pos-api's kdsroute.Router. Distinct base
// path from the /kds/* routes above: this hits the catalog endpoints (pos-api's CatalogHandler).

export interface SetCatalogItemKDSStationInput {
  sku: string;
  /** Omit/empty clears the override, reverting the item to category_filter/hot-beverage routing. */
  station_id?: string;
  outlet_id?: string;
}

export function useSetCatalogItemKDSStation() {
  const tenantID = useTenantID();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: SetCatalogItemKDSStationInput) =>
      apiClient.patch(`/api/v1/${tenantID}/pos/catalog/items/kds-station`, input),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['pos-catalog-items'] }),
  });
}

// ─── Tickets ──────────────────────────────────────────────────────────────────
// One list per outlet. The board filters by station and channel on the client (lib/kds/board)
// so every count it shows comes from the same rows.

export interface KDSTicketsFilter {
  stationId?: string;
  status?: KDSTicketStatus;
  /** Recency window in hours (server default 24). 0 shows every active ticket: a services
   *  production board holds multi-day jobs that must not drop off after a day. */
  sinceHours?: number;
  /** Day view: every ticket of the tenant-local day (served and voided too). */
  view?: 'day';
  /** YYYY-MM-DD in the tenant zone; empty means today. Day view only. */
  date?: string;
  /** 0..23 drills the day view down to one hour. */
  hour?: number | null;
  /** Poll interval; false stops polling (a past day never changes). Default 5s; the KDS board
   *  passes the outlet's kds_refresh_seconds (60..300) and gets live changes over the socket. */
  refetchMs?: number | false;
}

export interface KDSTicketsResponse {
  data: KDSTicket[];
  total?: number;
  /** Day view: more tickets than one page; the hourly summary still counts them all. */
  truncated?: boolean;
  date?: string;
  timezone?: string;
}

/** Shared by every ticket mutation so the board and the day summary refresh together. */
const invalidateBoard = (qc: ReturnType<typeof useQueryClient>) => {
  qc.invalidateQueries({ queryKey: ['kds-tickets'] });
  qc.invalidateQueries({ queryKey: ['kds-day-summary'] });
};

export function useKDSTickets(filter?: KDSTicketsFilter) {
  const tenantID = useTenantID();
  // The list is outlet-scoped (X-Outlet-ID), so the key must carry the outlet.
  const outletID = useEffectiveOutletID();
  // Pushes from the shared KDS socket invalidate this query; poll slowly while it is open. A caller
  // may set its own interval (the board's kds_refresh_seconds) or false to stop polling (a past day).
  const socketOpen = useKDSSocketOpen();
  const { refetchMs, ...params } = filter ?? {};
  return useQuery({
    queryKey: ['kds-tickets', tenantID, outletID, params],
    queryFn: () =>
      apiClient.get<KDSTicketsResponse>(`${basePath(tenantID)}/tickets`, {
        ...(params.stationId ? { station_id: params.stationId } : {}),
        ...(params.status ? { status: params.status } : {}),
        ...(params.sinceHours != null ? { since_hours: String(params.sinceHours) } : {}),
        ...(params.view ? { view: params.view } : {}),
        ...(params.date ? { date: params.date } : {}),
        ...(params.hour != null ? { hour: String(params.hour) } : {}),
      }),
    select: withDishes<KDSTicketsResponse>,
    enabled: !!tenantID,
    staleTime: 5_000,
    refetchInterval: refetchMs === false ? false : (refetchMs ?? (socketOpen ? 30_000 : 5_000)),
    // Reload in place: the cards stay while a refetch, an hour or a date change loads.
    placeholderData: keepPreviousData,
  });
}

// ─── Day summary ──────────────────────────────────────────────────────────────
// pos-api aggregates the day in SQL (kds.BuildDaySummary): all 24 hours plus the item tally of the
// selected window, so counts never depend on how many ticket cards were loaded.

export interface KDSHourBucket {
  hour: number;
  start: string;
  tickets: number;
  active: number;
  served: number;
  voided: number;
  items: number;
  served_items: number;
}

export interface KDSItemTally {
  name: string;
  total: number;
  active: number;
  served: number;
  voided: number;
}

export interface KDSDaySummary {
  date: string;
  timezone: string;
  hour?: number;
  hours: KDSHourBucket[];
  items: KDSItemTally[];
  totals: KDSHourBucket;
}

export function useKDSDaySummary(filter: {
  date?: string;
  hour?: number | null;
  stationId?: string | null;
  refetchMs?: number | false;
  /** False skips the request (the live view has no use for it). */
  enabled?: boolean;
}) {
  const tenantID = useTenantID();
  const outletID = useEffectiveOutletID();
  const { refetchMs = 15_000, enabled = true, ...params } = filter;
  return useQuery({
    queryKey: ['kds-day-summary', tenantID, outletID, params],
    queryFn: () =>
      apiClient.get<KDSDaySummary>(`${basePath(tenantID)}/tickets/day-summary`, {
        ...(params.date ? { date: params.date } : {}),
        ...(params.hour != null ? { hour: String(params.hour) } : {}),
        ...(params.stationId ? { station_id: params.stationId } : {}),
      }),
    enabled: !!tenantID && enabled,
    staleTime: 10_000,
    refetchInterval: refetchMs,
    placeholderData: keepPreviousData,
  });
}

// ─── Ticket Actions ───────────────────────────────────────────────────────────

/** One mutation shape for every ticket transition; each refreshes the board list. */
function useTicketTransition(action: 'start' | 'ready' | 'serve') {
  const tenantID = useTenantID();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (ticketId: string) =>
      apiClient.post(`${basePath(tenantID)}/tickets/${ticketId}/${action}`),
    onSuccess: () => invalidateBoard(qc),
  });
}

export const useStartTicket = () => useTicketTransition('start');
export const useReadyTicket = () => useTicketTransition('ready');
export const useServeTicket = () => useTicketTransition('serve');

export function useCallWaiter() {
  const tenantID = useTenantID();
  return useMutation({
    mutationFn: (ticketId: string) =>
      apiClient.post(`${basePath(tenantID)}/tickets/${ticketId}/call-waiter`),
  });
}

/**
 * useClearBoard bulk-serves all active tickets for the current outlet (optionally only those
 * older than `olderThanHours`). Lets a manager clear a cluttered board from a single terminal —
 * essential when the kitchen has no device to bump tickets one by one.
 */
export function useClearBoard() {
  const tenantID = useTenantID();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => apiClient.post<{ cleared: number }>(`${basePath(tenantID)}/tickets/clear`, {}),
    onSuccess: () => invalidateBoard(qc),
  });
}
