/**
 * Which version of the product list this device has saved, per tenant and outlet.
 *
 * A full reload of the list is one request per 500 products, so the till reloads only when the
 * server's version (`GET /pos/catalog/version`) differs from the saved one, or when the saved list
 * is a few minutes old. The version is read before the products, so a change that lands during a
 * reload shows up as a new version afterwards. All tabs of a device share the saved list.
 *
 * The version also names the user who loaded the list, because only some users receive cost prices:
 * the next person to sign in on the till gets a list of their own.
 */
export interface SavedCatalog {
  /** From catalogVersion. */
  version: string;
  /** When the list was saved, in milliseconds. */
  at: number;
}

/** Under the 5 minutes of the background pull, so each pull that finds an older list reloads it. */
export const CATALOG_MAX_AGE_MS = 4 * 60_000;

/** The server's version as seen by one user. */
export const catalogVersion = (userID: string, serverVersion: string) => `${userID}/${serverVersion}`;

const storageKey = (tenantID: string, outletID: string) => `pos-catalog-saved:${tenantID}:${outletID}`;

export function savedCatalog(tenantID: string, outletID: string): SavedCatalog | null {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey(tenantID, outletID)) ?? 'null');
    return typeof saved?.version === 'string' && typeof saved?.at === 'number' ? saved : null;
  } catch {
    return null; // no storage: the till reloads as if nothing was saved
  }
}

export function markCatalogSaved(tenantID: string, outletID: string, version: string, at = Date.now()): void {
  try {
    localStorage.setItem(storageKey(tenantID, outletID), JSON.stringify({ version, at }));
  } catch { /* storage full or blocked: the next check reloads the list */ }
}

export function forgetSavedCatalog(tenantID: string, outletID: string): void {
  try {
    localStorage.removeItem(storageKey(tenantID, outletID));
  } catch { /* see markCatalogSaved */ }
}

/** Whether the saved list is new enough for the background pull to leave it alone. */
export function savedRecently(saved: SavedCatalog | null, now = Date.now()): boolean {
  if (!saved) return false;
  const age = now - saved.at;
  return age >= 0 && age < CATALOG_MAX_AGE_MS; // a clock set back must not keep an old list
}
