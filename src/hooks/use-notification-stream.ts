'use client';

import { useEffect, useRef, useCallback } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { playNotificationChime } from '@/lib/sounds';
import { apiClient } from '@/lib/api/client';
import { reloadOrdersSoon, setOrdersLive } from '@/lib/pos/orders-live';

// Stream against the API host (matches REST/SSE), not the UI host.
const API_BASE = process.env.NEXT_PUBLIC_API_URL || 'https://posapi.codevertexafrica.com';

// EtimsFiscalizedPayload is pushed by pos-api the instant a sale is signed with KRA (sync
// checkout sign or the async transmitted event), so the open receipt merges the TIMS block
// without polling. The window event `pos:etims-fiscalized` re-broadcasts it (detail = payload).
export interface EtimsFiscalizedPayload {
  order_id: string;
  order_number: string;
  invoice_number: string;
  cu_invoice_no: string;
  scu_id: string;
  rcpt_sign: string;
  qr_code_url: string;
  kra_pin: string;
}

export const ETIMS_FISCALIZED_EVENT = 'pos:etims-fiscalized';

export type NotificationStreamMessage =
  | { type: 'order_ready_for_payment'; payload: { order_id: string; order_number: string } }
  | { type: 'waiter_called'; payload: { order_id: string; order_number: string } }
  | { type: 'etims_fiscalized'; payload: EtimsFiscalizedPayload }
  | { type: 'catalog_changed'; payload: { tenant_id: string } }
  // An order of the company was posted, changed or paid on some device.
  | { type: 'orders_changed'; payload: { tenant_id: string } }
  | { type: 'customer_balance_changed'; payload: { tenant_id: string; contact_id?: string; customer_identifier?: string } }
  // Pushed by pos-api's subscription CacheSubscriber the instant a platform admin grants/revokes
  // a TenantFeatureGrant add-on, or the tenant's subscription plan/status otherwise changes —
  // see internal/platform/subscriptions/subscriber.go. Thin nudge only, never trusted as data.
  | { type: 'entitlements_changed'; payload: { tenant_id: string } }
  | { type: 'ping' | 'pong'; payload: { ts: number } };

interface UseNotificationStreamOptions {
  tenantID: string;
  userID?: string;
  onMessage?: (msg: NotificationStreamMessage) => void;
}

const RECONNECT_BASE_MS = 2_000;
const RECONNECT_MAX_MS = 30_000;
const PING_INTERVAL_MS = 25_000;

/**
 * Connects to the POS notification WebSocket endpoint:
 *   GET /api/v1/{tenantID}/pos/notifications/stream?user_id={userID}
 *
 * On order_ready_for_payment: plays a chime and invalidates the orders cache.
 * Falls back gracefully if WebSocket is unavailable.
 */
export function useNotificationStream({ tenantID, userID, onMessage }: UseNotificationStreamOptions) {
  const qc = useQueryClient();
  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pingTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  const attemptRef = useRef(0);
  const unmountedRef = useRef(false);

  const connect = useCallback(() => {
    if (unmountedRef.current || !tenantID) return;
    if (typeof WebSocket === 'undefined') return;

    // https→wss, http→ws. Auth header can't be set on a browser WS, so the
    // access token rides as a query param (pos-api promotes it server-side).
    const wsBase = API_BASE.replace(/^http/, 'ws');
    const params = new URLSearchParams();
    if (userID) params.set('user_id', userID);
    const token = apiClient.getAccessToken();
    if (token) params.set('access_token', token);
    const qs = params.toString();
    const url = `${wsBase}/api/v1/${tenantID}/pos/notifications/stream${qs ? `?${qs}` : ''}`;

    const ws = new WebSocket(url);
    wsRef.current = ws;

    ws.onopen = () => {
      attemptRef.current = 0;
      setOrdersLive(true);
      // Catch up on what changed while there was no connection.
      reloadOrdersSoon(qc);
      pingTimer.current = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'ping', payload: { ts: Date.now() } }));
        }
      }, PING_INTERVAL_MS);
    };

    ws.onmessage = (event) => {
      let msg: NotificationStreamMessage;
      try {
        msg = JSON.parse(event.data as string) as NotificationStreamMessage;
      } catch {
        return;
      }

      if (msg.type === 'order_ready_for_payment' || msg.type === 'waiter_called') {
        playNotificationChime();
        qc.invalidateQueries({ queryKey: ['pos-orders'] });
        qc.invalidateQueries({ queryKey: ['pos-notifications'] });
      }

      // eTIMS fiscal identity just landed for a sale — re-broadcast as a window event so the
      // open receipt (terminal-context) merges the KRA TIMS block instantly, replacing its poll.
      if (msg.type === 'etims_fiscalized' && typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent(ETIMS_FISCALIZED_EVENT, { detail: msg.payload }));
      }

      if (msg.type === 'orders_changed') reloadOrdersSoon(qc);

      // Inventory changed for this tenant — check the catalog version NOW instead of waiting for the
      // ~45s poll (which stays as the socket-down fallback). The check reloads the catalog once when
      // the version is new; asking for the catalog here as well used to load it twice.
      if (msg.type === 'catalog_changed') {
        qc.invalidateQueries({ queryKey: ['pos-catalog-version'] }); // = CATALOG_VERSION_QUERY_KEY (usePOS)
      }

      // A customer's AR/credit balance changed from another till or from treasury-ui directly —
      // refresh any open Add-Sale/payment view reading that figure (useClientCredit /
      // useClientCreditByIdentifier both key on this same prefix) instead of leaving it stale
      // until the page is reopened.
      if (msg.type === 'customer_balance_changed') {
        qc.invalidateQueries({ queryKey: ['pos-client-credit', tenantID] });
      }

      if (msg.type === 'entitlements_changed') {
        // Refetch the shared subscription query (hooks/use-subscription.ts) instead of
        // trusting anything from the push payload itself. Last known info stays on screen.
        qc.invalidateQueries({ queryKey: ['subscription'] });
      }

      onMessage?.(msg);
    };

    ws.onerror = () => {
      // onclose handles reconnect
    };

    ws.onclose = () => {
      if (pingTimer.current) clearInterval(pingTimer.current);
      if (wsRef.current === ws) setOrdersLive(false);
      if (unmountedRef.current) return;
      const delay = Math.min(RECONNECT_BASE_MS * 2 ** attemptRef.current, RECONNECT_MAX_MS);
      attemptRef.current += 1;
      reconnectTimer.current = setTimeout(connect, delay);
    };
  }, [tenantID, userID, onMessage, qc]);

  useEffect(() => {
    unmountedRef.current = false;
    connect();
    return () => {
      unmountedRef.current = true;
      if (reconnectTimer.current) clearTimeout(reconnectTimer.current);
      if (pingTimer.current) clearInterval(pingTimer.current);
      wsRef.current?.close(1000, 'component unmounted');
    };
  }, [connect]);
}
