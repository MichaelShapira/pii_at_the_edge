/**
 * Property-based tests for the 500 ms Scan_Trigger coalescer.
 *
 * Property 19 (from design.md): "Scan_Trigger coalescing".
 * For any sequence of Scan_Trigger events with ascending timestamps
 * `t_1, ..., t_n`, the number of scans the dispatcher emits SHALL equal
 * the number of maximal clusters separated by gaps strictly greater than
 * 500 ms. Empty input → 0 clusters.
 *
 * @see Requirements 14.10 (Property 19)
 */

import { describe, expect, test } from 'vitest';
import fc from 'fast-check';

import { coalesceTimestamps, coalesceClusters } from './coalesce';

// ---------------------------------------------------------------------------
// Arbitraries
// ---------------------------------------------------------------------------

/**
 * Ascending-sorted timestamp sequences (ties allowed). Range 0..10_000 is
 * wide enough to generate both intra-cluster gaps (<=500) and inter-cluster
 * gaps (>500) with reasonable probability, and lengths 0..50 exercise
 * empty, singleton, and multi-cluster shapes.
 */
const sortedTimestampsArb = fc
  .array(fc.nat({ max: 10_000 }), { minLength: 0, maxLength: 50 })
  .map((arr) => {
    const sorted = [...arr].sort((a, b) => a - b);
    return sorted;
  });

// ---------------------------------------------------------------------------
// Reference implementation
// ---------------------------------------------------------------------------

/**
 * Spec-faithful reference count: start one cluster, then increment each
 * time a consecutive pair exceeds `gap`. Empty → 0.
 */
function reference(ts: number[], gap: number): number {
  if (ts.length === 0) return 0;
  let c = 1;
  for (let i = 1; i < ts.length; i++) {
    if (ts[i]! - ts[i - 1]! > gap) c++;
  }
  return c;
}

// ---------------------------------------------------------------------------
// Property 19
// ---------------------------------------------------------------------------

describe('Property 19: Scan_Trigger coalescing (Req 14.10)', () => {
  test('count matches reference over arbitrary sorted timestamps', () => {
    fc.assert(
      fc.property(sortedTimestampsArb, (ts) => {
        expect(coalesceTimestamps(ts, 500)).toBe(reference(ts, 500));
      }),
      { numRuns: 100 },
    );
  });

  test('clusters concatenate back to input and count matches', () => {
    fc.assert(
      fc.property(sortedTimestampsArb, (ts) => {
        const clusters = coalesceClusters(ts, 500);
        expect(clusters.length).toBe(coalesceTimestamps(ts, 500));
        expect(clusters.flat()).toEqual(ts);
        for (const c of clusters) {
          expect(c.length).toBeGreaterThan(0);
          for (let i = 1; i < c.length; i++) {
            expect(c[i]! - c[i - 1]!).toBeLessThanOrEqual(500);
          }
        }
      }),
      { numRuns: 100 },
    );
  });

  // -------------------------------------------------------------------------
  // Focused edge cases — pin down the boundary behaviour that the property
  // tests cover only probabilistically.
  // -------------------------------------------------------------------------

  test('empty input yields zero clusters', () => {
    expect(coalesceTimestamps([], 500)).toBe(0);
    expect(coalesceClusters([], 500)).toEqual([]);
  });

  test('single element yields one cluster', () => {
    expect(coalesceTimestamps([42], 500)).toBe(1);
    expect(coalesceClusters([42], 500)).toEqual([[42]]);
  });

  test('two elements exactly 500 ms apart stay in one cluster', () => {
    // Boundary rule: a new cluster starts only when the gap is STRICTLY
    // greater than 500 ms, so 500 is still intra-cluster.
    expect(coalesceTimestamps([0, 500], 500)).toBe(1);
    expect(coalesceClusters([0, 500], 500)).toEqual([[0, 500]]);
  });

  test('two elements 501 ms apart split into two clusters', () => {
    expect(coalesceTimestamps([0, 501], 500)).toBe(2);
    expect(coalesceClusters([0, 501], 500)).toEqual([[0], [501]]);
  });
});
