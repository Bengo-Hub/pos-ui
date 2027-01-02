'use client';

/**
 * Keeps every open order list current. pos-api pushes `orders_changed` on the notification socket when
 * an order of the company is posted, changed or paid on any device. While the socket is down the lists
 * ask for themselves every half minute instead (useOrders).
 */

import type { QueryClient } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';

/** Order lists reload this long after a push, so a burst of changes is one reload. */
const RELOAD_AFTER_MS = 750;

/** How often an order list asks for itself while the socket is down. */
export const ORDERS_POLL_MS = 30_000;

let timer: ReturnType<typeof setTimeout> | null = null;

/** Reloads the order lists, their totals and the tables that are on screen. */
export function reloadOrdersSoon(qc: QueryClient) {
  // The first push of a burst starts the clock and later ones do not move it: a busy shop that never
  // stops selling must still see its list change.
  timer ??= setTimeout(() => {
    timer = null;
    for (const key of ['pos-orders', 'pos-orders-summary', 'pos-tables']) {
      void qc.invalidateQueries({ queryKey: [key] });
    }
  }, RELOAD_AFTER_MS);
}

let open = false;
const listeners = new Set<() => void>();

export function setOrdersLive(now: boolean) {
  if (open === now) return;
  open = now;
  listeners.forEach((tell) => tell());
}

function subscribe(tell: () => void) {
  listeners.add(tell);
  return () => {
    listeners.delete(tell);
  };
}

/** True while changes are pushed to this tab. */
export function useOrdersLive(): boolean {
  return useSyncExternalStore(subscribe, () => open, () => false);
}
