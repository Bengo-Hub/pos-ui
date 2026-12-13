/**
 * The last oversell report (C13 item 10): items that went below zero once the offline queue
 * drained. Kept in the IndexedDB kv cache so the Sync Monitor can show it after a reload.
 */
import { getKV, kvKey, setKV } from '@/lib/db/kv-cache';

export interface OversellRow {
  sku: string;
  name: string;
  stock: number;
}

export interface OversellReport {
  at: string;
  items: OversellRow[];
}

const DATASET = 'oversell-report';

export async function saveOversellReport(tenantId: string, items: OversellRow[]): Promise<void> {
  await setKV(kvKey(DATASET, tenantId), tenantId, { at: new Date().toISOString(), items } satisfies OversellReport);
}

export async function getOversellReport(tenantId: string): Promise<OversellReport | undefined> {
  return getKV<OversellReport>(kvKey(DATASET, tenantId));
}
