/**
 * Tests for the Operating_Point → Viterbi bias lookup.
 *
 * Property 5 (from design.md): "Operating_Point maps to documented Viterbi
 * bias". For every `op` in `OPERATING_POINTS`, `biasFor(op)` SHALL equal
 * the value documented in the "Operating_Point → Viterbi bias" table:
 *
 *   high_precision → +2.0
 *   balanced       →  0.0
 *   high_recall    → -2.0
 *
 * The test deliberately encodes the documented values in a local
 * `REFERENCE` object so the implementation is checked against an
 * independent source of truth rather than itself.
 *
 * @see Requirements 3.3, 14.9 (Property 5)
 */

import { describe, expect, test } from 'vitest';
import fc from 'fast-check';

import { OPERATING_POINTS, type OperatingPoint } from '@shared/finding';

import { OPERATING_POINT_BIAS, biasFor } from './operating-points';

/**
 * Independent source-of-truth mirror of the documented table in
 * `design.md`. Kept inline (not imported) so the property genuinely
 * cross-checks the implementation rather than comparing the lookup to
 * itself.
 */
const REFERENCE: Readonly<Record<OperatingPoint, number>> = {
  high_precision: 2.0,
  balanced: 0.0,
  high_recall: -2.0,
} as const;

// ---------------------------------------------------------------------------
// Property 5
// ---------------------------------------------------------------------------

describe('Property 5: Operating_Point → Viterbi bias', () => {
  test('biasFor(op) equals the documented value for every Operating_Point', () => {
    fc.assert(
      fc.property(fc.constantFrom(...OPERATING_POINTS), (op) => {
        expect(biasFor(op)).toBe(REFERENCE[op]);
      }),
      { numRuns: 100 },
    );
  });

  test('OPERATING_POINT_BIAS has exactly the three documented keys — no extras, no missing', () => {
    expect(Object.keys(OPERATING_POINT_BIAS).sort()).toEqual(
      [...OPERATING_POINTS].sort(),
    );
  });
});
