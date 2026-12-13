/**
 * Offline PIN sign-in session tokens (C13 item 11). Pure, so node tests cover it.
 *
 * Signing in by PIN with no network cannot mint a server token. If the same person's real token
 * is still valid it is reused, so their offline sales replay under it the moment the network
 * returns. Otherwise the session carries a marked offline token. The sync worker never sends a
 * marked token: it shows "sign in to sync" and waits, instead of replaying every queued sale into
 * a 401.
 */

const PREFIX = 'offline-session:';
const LEGACY_PLACEHOLDER = 'offline-terminal-session';

export function makeOfflineSessionToken(userId: string, now = Date.now()): string {
  return `${PREFIX}${userId}:${now}`;
}

export function isOfflineSessionToken(token: string | null | undefined): boolean {
  return !!token && (token === LEGACY_PLACEHOLDER || token.startsWith(PREFIX));
}

export function offlineSessionUser(token: string): string | undefined {
  if (!token.startsWith(PREFIX)) return undefined;
  return token.slice(PREFIX.length).split(':')[0] || undefined;
}

function decodePayload(token: string): Record<string, unknown> | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const json = typeof atob === 'function'
      ? decodeURIComponent(escape(atob(b64)))
      : Buffer.from(b64, 'base64').toString('utf8');
    return JSON.parse(json);
  } catch {
    return null;
  }
}

/**
 * The token to keep for an offline PIN sign-in: the current real token when it belongs to the
 * person signing in and has at least a minute left; otherwise null (use a marked offline token).
 */
export function reusableTokenFor(token: string | null | undefined, userId: string, now = Date.now()): string | null {
  if (!token || isOfflineSessionToken(token)) return null;
  const p = decodePayload(token);
  if (!p || p.sub !== userId) return null;
  const exp = typeof p.exp === 'number' ? p.exp * 1000 : 0;
  return exp - now > 60_000 ? token : null;
}
