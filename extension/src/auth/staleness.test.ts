/**
 * Property-based tests for the token staleness predicate.
 *
 * @see Requirement 5.3 (Property 10)
 */

import { describe, expect, test } from 'vitest';
import fc from 'fast-check';

import { STALENESS_WINDOW_MS, isStale } from './staleness';

// ---------------------------------------------------------------------------
// Property 10: Token staleness predicate
// ---------------------------------------------------------------------------

describe('Property 10: token staleness predicate', () => {
  test('isStale(now, expiresAt) === (now >= expiresAt - 300_000)', () => {
    // `fc.integer` defaults to 32-bit signed ints which more than spans
    // the `(now, expiresAt)` space we care about while keeping shrinking
    // fast. Using unconstrained pairs exercises both "already expired"
    // (now > expiresAt) and "fresh with plenty of runway" regimes.
    fc.assert(
      fc.property(fc.integer(), fc.integer(), (now, expiresAt) => {
        expect(isStale(now, expiresAt)).toBe(
          now >= expiresAt - STALENESS_WINDOW_MS,
        );
      }),
      { numRuns: 100 },
    );
  });

  test('STALENESS_WINDOW_MS equals five minutes in milliseconds', () => {
    // Pinning the constant keeps a regression test against Requirement 5.3
    // even if the implementation is later rewritten in terms of seconds.
    expect(STALENESS_WINDOW_MS).toBe(300_000);
  });

  test('boundary: exactly at expiresAt - STALENESS_WINDOW_MS is stale', () => {
    // The spec reads `now >= expiresAt - 300_000` so the boundary case is
    // stale (inclusive). Keep as an explicit regression guard.
    fc.assert(
      fc.property(fc.integer(), (expiresAt) => {
        expect(isStale(expiresAt - STALENESS_WINDOW_MS, expiresAt)).toBe(true);
        expect(isStale(expiresAt - STALENESS_WINDOW_MS - 1, expiresAt)).toBe(
          false,
        );
      }),
      { numRuns: 100 },
    );
  });
});
