/**
 * Fixture Parquet data used by `athena-views.integration.test.ts`.
 *
 * Why this exists
 * ---------------
 * The Athena integration test needs deterministic rows on disk so that it
 * can assert the shape (not just the executability) of each view. The
 * sample covers:
 *
 *  - All 8 PII categories (so `v_findings_by_category`, `v_exec_pii_capture_rate`,
 *    `v_exec_top_risky_domains`, and `v_secret_and_account_findings` have
 *    something to group on).
 *  - 3 distinct users (so `v_findings_by_user`, `v_exec_total_scans.total_users`,
 *    and `v_exec_adoption_trend` see > 1 group).
 *  - 2 distinct dates within the same partition-projected window
 *    (so `v_findings_timeline` has multiple rows).
 *  - A mix of confidence scores straddling 0.95 (so
 *    `v_high_confidence_findings` is non-empty but also non-trivial).
 *  - Both `secret` and `account_number` rows (for
 *    `v_secret_and_account_findings`).
 *  - All 3 Operating_Points (for `v_exec_operating_point_distribution`).
 *
 * Schema matches the Glue/Athena table declared in
 * `lib/analytics-stack.ts` and the Parquet column order in
 * `extension/src/shared/finding.ts` (`PARQUET_FIELDS`).
 */

/**
 * Local re-declaration of the Finding shape. We intentionally don't import
 * from `../../../extension/src/shared/finding.ts` because the infra
 * `tsconfig.json` doesn't include the extension workspace — and we want
 * the integration test to be self-contained so it can be moved around
 * without dragging the extension with it. The column names and types are
 * asserted against the Glue table schema by the existing
 * `analytics-stack.test.ts` snapshot, so any drift would fail there.
 */
export interface FixtureFinding {
  finding_id: string;
  user_id: string;
  scan_timestamp: string;
  source_url: string;
  page_title: string;
  pii_category: string;
  matched_text: string;
  confidence_score: number;
  operating_point: string;
  extension_version: string;
}

/**
 * The 10 column names in on-disk order (must match
 * `PARQUET_FIELDS` from the extension and the Glue table definition).
 */
export const PARQUET_COLUMNS = [
  'finding_id',
  'user_id',
  'scan_timestamp',
  'source_url',
  'page_title',
  'pii_category',
  'matched_text',
  'confidence_score',
  'operating_point',
  'extension_version',
] as const;

/** Parquet logical type per column (matches `FINDING_PARQUET_TYPES`). */
export const PARQUET_TYPES: Readonly<
  Record<(typeof PARQUET_COLUMNS)[number], 'STRING' | 'DOUBLE'>
> = {
  finding_id: 'STRING',
  user_id: 'STRING',
  scan_timestamp: 'STRING',
  source_url: 'STRING',
  page_title: 'STRING',
  pii_category: 'STRING',
  matched_text: 'STRING',
  confidence_score: 'DOUBLE',
  operating_point: 'STRING',
  extension_version: 'STRING',
};

/**
 * Representative partitions exercised by the integration test. All rows
 * live under `year=2025/month=02/day={14,15}`, within the projection
 * range (2024–2099) declared on the Glue table. Partitions are
 * date-only; `user_id` is a column, not a partition key.
 */
export const FIXTURE_PARTITIONS = [
  { year: '2025', month: '02', day: '14' },
  { year: '2025', month: '02', day: '15' },
] as const;

/**
 * Full sample set spanning all 8 PII categories, 3 users, 2 days, and all
 * 3 Operating_Points. Grouped by (date-only) partition so tests can seed
 * each prefix in a single PutObject. `user_id` varies within a partition.
 */
export const SAMPLE_FINDINGS_BY_PARTITION: Readonly<
  Record<string, readonly FixtureFinding[]>
> = {
  // ---- 2025-02-14: user-a, 4 rows, 4 categories, mixed confidence.
  'year=2025/month=02/day=14': [
    {
      finding_id: '11111111-1111-4111-8111-111111111111',
      user_id: 'test-user-a',
      scan_timestamp: '2025-02-14T10:30:00Z',
      source_url: 'https://example.com/profile',
      page_title: 'Profile — Example',
      pii_category: 'private_email',
      matched_text: 'alice@example.com',
      confidence_score: 0.98,
      operating_point: 'balanced',
      extension_version: '0.1.0',
    },
    {
      finding_id: '11111111-1111-4111-8111-111111111112',
      user_id: 'test-user-a',
      scan_timestamp: '2025-02-14T10:30:00Z',
      source_url: 'https://example.com/profile',
      page_title: 'Profile — Example',
      pii_category: 'private_phone',
      matched_text: '+1-555-0100',
      confidence_score: 0.87,
      operating_point: 'balanced',
      extension_version: '0.1.0',
    },
    {
      finding_id: '11111111-1111-4111-8111-111111111113',
      user_id: 'test-user-a',
      scan_timestamp: '2025-02-14T11:05:00Z',
      source_url: 'https://example.com/contact',
      page_title: 'Contact',
      pii_category: 'private_address',
      matched_text: '1600 Amphitheatre Pkwy',
      confidence_score: 0.91,
      operating_point: 'high_recall',
      extension_version: '0.1.0',
    },
    {
      finding_id: '11111111-1111-4111-8111-111111111114',
      user_id: 'test-user-a',
      scan_timestamp: '2025-02-14T11:05:00Z',
      source_url: 'https://example.com/contact',
      page_title: 'Contact',
      pii_category: 'private_person',
      matched_text: 'Alice Example',
      confidence_score: 0.96,
      operating_point: 'high_recall',
      extension_version: '0.1.0',
    },
  ],
  // ---- 2025-02-15: user-b + user-c, 4 rows; includes `secret` and `account_number`.
  'year=2025/month=02/day=15': [
    {
      finding_id: '22222222-2222-4222-8222-222222222221',
      user_id: 'test-user-b',
      scan_timestamp: '2025-02-15T09:00:00Z',
      source_url: 'https://risky.example.net/dashboard',
      page_title: 'Dashboard',
      pii_category: 'secret',
      matched_text: 'AKIAIOSFODNN7EXAMPLE',
      confidence_score: 0.99,
      operating_point: 'high_precision',
      extension_version: '0.1.0',
    },
    {
      finding_id: '22222222-2222-4222-8222-222222222222',
      user_id: 'test-user-b',
      scan_timestamp: '2025-02-15T09:15:00Z',
      source_url: 'https://risky.example.net/dashboard',
      page_title: 'Dashboard',
      pii_category: 'private_url',
      matched_text: 'https://private.example.net/u/42',
      confidence_score: 0.82,
      operating_point: 'high_precision',
      extension_version: '0.1.0',
    },
    {
      finding_id: '33333333-3333-4333-8333-333333333331',
      user_id: 'test-user-c',
      scan_timestamp: '2025-02-15T14:20:00Z',
      source_url: 'https://bank.example.org/statement',
      page_title: 'Statement',
      pii_category: 'account_number',
      matched_text: '4111-1111-1111-1111',
      confidence_score: 0.97,
      operating_point: 'balanced',
      extension_version: '0.1.0',
    },
    {
      finding_id: '33333333-3333-4333-8333-333333333332',
      user_id: 'test-user-c',
      scan_timestamp: '2025-02-15T14:20:00Z',
      source_url: 'https://bank.example.org/statement',
      page_title: 'Statement',
      pii_category: 'private_date',
      matched_text: '1985-07-04',
      confidence_score: 0.78,
      operating_point: 'balanced',
      extension_version: '0.1.0',
    },
  ],
};

/** Flattened view of the sample data (useful for global assertions). */
export const ALL_SAMPLE_FINDINGS: readonly FixtureFinding[] = Object.values(
  SAMPLE_FINDINGS_BY_PARTITION,
).flat();
