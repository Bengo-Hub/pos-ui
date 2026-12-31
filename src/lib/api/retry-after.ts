/** The longest the till waits by itself. A longer wait is an error the page shows. */
const MAX_WAIT_MS = 10_000;
const DEFAULT_WAIT_MS = 2_000;

/**
 * How long to wait before repeating a read the server refused with 429, from its Retry-After header
 * in seconds. Returns null when it asks for longer than the till should wait on its own.
 */
export function retryAfterMs(header: unknown): number | null {
  const seconds = Number(header);
  if (header == null || header === '' || !Number.isFinite(seconds) || seconds < 0) return DEFAULT_WAIT_MS;
  const ms = Math.max(seconds * 1000, 500);
  return ms > MAX_WAIT_MS ? null : ms;
}
