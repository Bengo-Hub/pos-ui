// C13 item 11: the offline PIN sign-in used the fixed placeholder 'offline-terminal-session' as
// its bearer token. On reconnect every queued replay sent it, got 401, and the drain hammered the
// API until someone signed in again. The token is now either the same person's still-valid real
// token or a marked offline token the drain recognises and never sends.
// Run from pos-ui/: node --experimental-strip-types --test node-tests/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  makeOfflineSessionToken, isOfflineSessionToken, offlineSessionUser, reusableTokenFor,
} from '../src/lib/auth/offline-session.ts';

function jwt(payload: Record<string, unknown>): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'HS256' })}.${b64(payload)}.sig`;
}

test('offline tokens are marked and name their user', () => {
  const t = makeOfflineSessionToken('user-1', 1000);
  assert.equal(isOfflineSessionToken(t), true);
  assert.equal(offlineSessionUser(t), 'user-1');
  assert.equal(isOfflineSessionToken('offline-terminal-session'), true); // legacy placeholder
  assert.equal(isOfflineSessionToken(jwt({ sub: 'user-1' })), false);
  assert.equal(isOfflineSessionToken(null), false);
});

test("a still-valid real token of the same person is reused offline", () => {
  const now = 1_700_000_000_000;
  const good = jwt({ sub: 'user-1', exp: now / 1000 + 600 });
  assert.equal(reusableTokenFor(good, 'user-1', now), good);
  assert.equal(reusableTokenFor(good, 'user-2', now), null); // someone else's token
  assert.equal(reusableTokenFor(jwt({ sub: 'user-1', exp: now / 1000 - 1 }), 'user-1', now), null); // expired
  assert.equal(reusableTokenFor(makeOfflineSessionToken('user-1', now), 'user-1', now), null);
  assert.equal(reusableTokenFor('garbage', 'user-1', now), null);
});
