/**
 * Property 8: File names are unique under concurrency (Req 4.4).
 *
 * For any `N` concurrent invocations of `newFileName`, the resulting set of
 * names has cardinality `N` (no collisions). The production generator
 * derives its entropy from `crypto.randomUUID()`, so uniqueness is really a
 * property of the UUID source — this test exercises the wrapper under
 * batched Promise-based "concurrency" to mirror real usage where the
 * service worker may fire off many uploads back-to-back.
 *
 * **Validates: Requirements 4.4**
 */

import { describe, expect, test } from 'vitest';
import fc from 'fast-check';

import { newFileName } from './file-name';

describe('Property 8: file names unique under concurrency', () => {
  test('N parallel invocations yield N distinct names', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 500 }), async (n) => {
        const names = await Promise.all(
          Array.from({ length: n }, () => Promise.resolve(newFileName(42))),
        );
        expect(new Set(names).size).toBe(n);
      }),
      { numRuns: 100 },
    );
  });

  test('returned name matches <ts>_<uuid>.parquet pattern', () => {
    const name = newFileName(1_700_000_000_000);
    expect(name).toMatch(
      /^1700000000000_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.parquet$/i,
    );
  });
});
