/**
 * Property 7: S3 partition path derives from scan_timestamp (date only).
 *
 * Partitioned by year/month/day only. user_id is a column inside the
 * Parquet file, not a partition key.
 *
 * **Validates: Requirements 4.3**
 */

import { describe, expect, test } from 'vitest';
import fc from 'fast-check';

import { buildKey } from './partition-path';

/** Matches the path prefix produced by `buildKey`. Captures year/month/day. */
const PARTITION_RE =
  /^findings\/year=(\d{4})\/month=(\d{2})\/day=(\d{2})\//;

describe('Property 7: partition path derives from scan_timestamp', () => {
  test('year/month/day components match UTC calendar of scan_timestamp', () => {
    const tsArb = fc.integer({ min: 0, max: 4_102_444_800_000 });

    fc.assert(
      fc.property(tsArb, (ms) => {
        const date = new Date(ms);
        const scan_timestamp = date.toISOString();

        const key = buildKey({ scan_timestamp });
        const match = PARTITION_RE.exec(key);
        expect(match).not.toBeNull();
        const [, yearStr, monthStr, dayStr] = match!;

        expect(Number(yearStr)).toBe(date.getUTCFullYear());
        expect(Number(monthStr)).toBe(date.getUTCMonth() + 1);
        expect(Number(dayStr)).toBe(date.getUTCDate());

        // Zero-padding: month=02 not month=2
        expect(monthStr).toHaveLength(2);
        expect(dayStr).toHaveLength(2);
        expect(yearStr).toHaveLength(4);

        // Key ends in .parquet
        expect(key.endsWith('.parquet')).toBe(true);
      }),
      { numRuns: 100 },
    );
  });

  test('throws RangeError on invalid scan_timestamp', () => {
    expect(() =>
      buildKey({ scan_timestamp: 'not-a-date' }),
    ).toThrow(RangeError);
  });
});
