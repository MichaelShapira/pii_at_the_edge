// @vitest-environment node
/**
 * Property 6: Parquet serialization round-trip (Req 4.1, 4.2).
 *
 * For any list of Finding records satisfying the schema, the composition
 *
 *     readFindings ∘ writeFindings
 *
 * is the identity on all 10 Parquet columns. This test drives 100+
 * iterations of a fast-check generator that emits schema-legal Findings,
 * serializes them with the production writer, reads them back with the
 * production reader, and asserts deep equality per row.
 *
 * The `@vitest-environment node` override is required: the default project
 * environment is jsdom, but jsdom's `TextEncoder` returns a cross-realm
 * `Uint8Array` whose `instanceof Uint8Array` check fails inside
 * hyparquet-writer. Running this file under Node sidesteps that.
 */

import { describe, expect, test } from 'vitest';
import fc from 'fast-check';

import {
  PII_CATEGORIES,
  OPERATING_POINTS,
  type Finding,
} from '../shared/finding';
import { writeFindings, readFindings } from './parquet-writer';

/**
 * Schema-legal `Finding` generator. Constraints:
 *
 * - `finding_id` / `user_id`: UUIDv4 strings.
 * - `scan_timestamp`: ISO 8601 UTC between 2020-01-01 and 2099-12-31 so the
 *   generated timestamps stay inside the Athena partition-projection range
 *   (`projection.year.range` = 2024..2099; we extend slightly earlier here
 *   because the round-trip does not consult the partition range — the
 *   broader window just exercises the writer).
 * - `pii_category` / `operating_point`: categorical, drawn from the single
 *   source of truth in `shared/finding.ts`.
 * - `confidence_score`: finite float in `[0, 1]`. DOUBLE round-trip in
 *   Parquet is lossless for finite IEEE 754 values, so `toEqual` works.
 * - `extension_version`: SemVer `major.minor.patch` with each component in
 *   `[0, 9]`. Kept simple because SemVer normalization is not under test
 *   here.
 */
const findingArb = fc.record({
  finding_id: fc.uuid(),
  user_id: fc.uuid(),
  scan_timestamp: fc
    .date({
      min: new Date('2020-01-01T00:00:00Z'),
      max: new Date('2099-12-31T23:59:59Z'),
      noInvalidDate: true,
    })
    .map((d) => d.toISOString()),
  source_url: fc.webUrl(),
  page_title: fc.string({ maxLength: 80 }),
  pii_category: fc.constantFrom(...PII_CATEGORIES),
  matched_text: fc.string({ maxLength: 80 }),
  confidence_score: fc.float({
    min: Math.fround(0),
    max: Math.fround(1),
    noNaN: true,
  }),
  operating_point: fc.constantFrom(...OPERATING_POINTS),
  extension_version: fc.stringMatching(/^[0-9]\.[0-9]\.[0-9]$/),
}) as fc.Arbitrary<Finding>;

describe('Property 6: Parquet round-trip', () => {
  test('readFindings(writeFindings(f)) deep-equals f', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(findingArb, { maxLength: 20 }),
        async (findings) => {
          const bytes = await writeFindings(findings);
          const out = await readFindings(bytes);
          expect(out.length).toBe(findings.length);
          for (let i = 0; i < findings.length; i++) {
            // Float round-trip is lossless for DOUBLE; toEqual deep-compares
            // across all 10 Parquet columns.
            expect(out[i]).toEqual(findings[i]);
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  test('empty array round-trips to empty array', async () => {
    const bytes = await writeFindings([]);
    const out = await readFindings(bytes);
    expect(out).toEqual([]);
  });
});
