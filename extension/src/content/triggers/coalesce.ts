/**
 * Pure 500 ms Scan_Trigger coalescer.
 *
 * Requirement 14.10: "IF two Scan_Triggers fire within 500 milliseconds of
 * each other for the same target (for example, Enter key followed by form
 * submit), THEN THE Extension SHALL coalesce the events and perform only
 * one scan to avoid duplicate Findings."
 *
 * This module defines the coalescing primitive as two pure functions over a
 * sorted list of event timestamps. It does not own timers and performs no
 * I/O — the service worker pipeline (task 21) applies the coalescer to the
 * stream of ScanRequest messages emitted by the dispatcher in
 * `scan-trigger.ts`.
 *
 * Formal definition (matches the Property 19 acceptance criterion):
 *   Given a list `ts` sorted ascending, partition it into maximal contiguous
 *   runs ("clusters") such that every consecutive pair `(ts[i-1], ts[i])`
 *   inside a cluster satisfies `ts[i] - ts[i-1] <= gapMs`. A new cluster
 *   starts at index `i` whenever `ts[i] - ts[i-1] > gapMs`. Empty input → 0
 *   clusters.
 *
 * Contracts:
 *   - `timestamps` MUST be sorted ascending. Out-of-order input is treated
 *     as defined by the spec's formal rule (boundary test with the previous
 *     element), which for descending input effectively starts a new cluster
 *     per element — callers should not rely on this and should pre-sort.
 *   - `gapMs` defaults to 500 per Requirement 14.10. Non-positive values
 *     are permitted and cause every element to be its own cluster.
 *   - Both functions are pure and referentially transparent — no timers,
 *     no globals, no mutation of inputs.
 */

const DEFAULT_GAP_MS = 500;

/**
 * Returns the number of maximal clusters in `timestamps`, where two
 * adjacent timestamps belong to the same cluster iff their difference is
 * `<= gapMs`. Empty input returns `0`.
 *
 * Complexity: O(n) time, O(1) extra space.
 */
export function coalesceTimestamps(
  timestamps: readonly number[],
  gapMs: number = DEFAULT_GAP_MS,
): number {
  const n = timestamps.length;
  if (n === 0) return 0;

  let clusters = 1;
  // We use explicit index reads and the noUncheckedIndexedAccess-safe
  // pattern: pull into a local and check for `undefined`. Since we start
  // at i=1 and n>=1, ts[0] is always defined; the guards below keep the
  // type checker happy under strict optional indexing.
  for (let i = 1; i < n; i++) {
    const prev = timestamps[i - 1];
    const cur = timestamps[i];
    if (prev === undefined || cur === undefined) continue;
    if (cur - prev > gapMs) clusters++;
  }
  return clusters;
}

/**
 * Returns the same clustering as {@link coalesceTimestamps} but as groups
 * of timestamps rather than a count. Each inner array preserves input
 * order. Empty input returns `[]`.
 *
 * Useful for tests that want to inspect cluster boundaries, and for the
 * service worker pipeline when it needs the full grouping to pick a
 * representative event per cluster.
 */
export function coalesceClusters(
  timestamps: readonly number[],
  gapMs: number = DEFAULT_GAP_MS,
): number[][] {
  const n = timestamps.length;
  if (n === 0) return [];

  const out: number[][] = [];
  const first = timestamps[0];
  if (first === undefined) return out;

  let current: number[] = [first];
  for (let i = 1; i < n; i++) {
    const prev = timestamps[i - 1];
    const cur = timestamps[i];
    if (prev === undefined || cur === undefined) continue;
    if (cur - prev > gapMs) {
      out.push(current);
      current = [cur];
    } else {
      current.push(cur);
    }
  }
  out.push(current);
  return out;
}
