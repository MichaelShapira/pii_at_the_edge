/**
 * Integration test — 10 Athena views against a live workgroup (Task 31.1).
 *
 * Flow:
 *   1. Seed fixture Parquet files into the findings bucket at the
 *      `findings/year=YYYY/month=MM/day=DD/` partitions produced by
 *      `extension/src/upload/partition-path.ts`. `user_id` is a column
 *      inside each Parquet file, not part of the S3 key.
 *   2. Run each of the 10 views (`SELECT * FROM <db>.<view> LIMIT 10`)
 *      via `StartQueryExecution` + poll `GetQueryExecution` →
 *      `GetQueryResults`.
 *   3. Assert the result set has the expected column shape and at least
 *      the minimum expected row count.
 *
 * Requirements validated: 10.1–10.5 (auditor/SecOps views) and
 * 11.1–11.5 (executive views).
 *
 * Gating
 * ------
 * This suite requires a deployed AWS environment (or LocalStack with
 * Athena/Glue/S3). To keep CI green without the infra, the whole block
 * self-skips unless `RUN_INTEGRATION=1`. See `./README.md` for local run
 * instructions.
 *
 * Naming: the file ends in `.test.ts` so Vitest's default glob
 * (`test/**\/*.test.ts`) picks it up. The skip gate inside makes the
 * default CI run a no-op.
 */

import { beforeAll, describe, expect, test } from 'vitest';
import {
  AthenaClient,
  GetQueryExecutionCommand,
  GetQueryResultsCommand,
  StartQueryExecutionCommand,
} from '@aws-sdk/client-athena';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { parquetWriteBuffer } from 'hyparquet-writer';

import {
  ALL_SAMPLE_FINDINGS,
  FIXTURE_PARTITIONS,
  PARQUET_COLUMNS,
  PARQUET_TYPES,
  SAMPLE_FINDINGS_BY_PARTITION,
  type FixtureFinding,
} from './fixtures';

// ---------------------------------------------------------------------------
// Gate
// ---------------------------------------------------------------------------

const RUN = process.env.RUN_INTEGRATION === '1';

// Poll + query budget. Athena DDL/queries against tiny seed data usually
// finish in 2–5s, but first-query-after-idle can take > 30s in us-east-1.
const POLL_INTERVAL_MS = 2_000;
const QUERY_TIMEOUT_MS = 120_000;
const BEFORE_ALL_TIMEOUT_MS = 120_000;

// ---------------------------------------------------------------------------
// Per-view expected shape
// ---------------------------------------------------------------------------

/**
 * Declarative description of each view's expected result shape. We
 * intentionally avoid asserting exact row counts for views that depend on
 * `current_timestamp` (e.g. `v_exec_total_scans.last_30_days` window); we
 * only check column names and a lower-bound row count.
 */
interface ViewExpectation {
  readonly columns: readonly string[];
  /** Minimum number of data rows we expect given our fixture set. */
  readonly minRows: number;
}

const VIEW_EXPECTATIONS: Readonly<Record<string, ViewExpectation>> = {
  // --- Auditor / SecOps (Req 10.1–10.5) ---
  v_findings_by_category: {
    columns: ['pii_category', 'source_url', 'finding_count'],
    // 1 row per (category, source_url) pair in the fixture set. There
    // are 8 such pairs across the 8 findings; we just require ≥ 1.
    minRows: 1,
  },
  v_findings_by_user: {
    columns: ['user_id', 'finding_count', 'distinct_source_url_count'],
    // 3 distinct users in the fixture set.
    minRows: 3,
  },
  v_high_confidence_findings: {
    columns: [
      'matched_text',
      'source_url',
      'scan_timestamp',
      'user_id',
      'pii_category',
      'confidence_score',
    ],
    // 4 rows in fixtures have confidence_score > 0.95
    // (0.98, 0.96, 0.99, 0.97).
    minRows: 4,
  },
  v_findings_timeline: {
    columns: ['year', 'month', 'day', 'pii_category', 'finding_count'],
    // 2 distinct days × multiple categories → at least 2 rows.
    minRows: 2,
  },
  v_secret_and_account_findings: {
    columns: [
      'scan_timestamp',
      'user_id',
      'pii_category',
      'matched_text',
      'source_url',
      'confidence_score',
    ],
    // 1 `secret` + 1 `account_number` in fixtures.
    minRows: 2,
  },
  // --- Executive (Req 11.1–11.5) ---
  v_exec_total_scans: {
    columns: ['window_label', 'total_scans', 'total_findings', 'total_users'],
    // 2 UNION ALL rows: `all_time` and `last_30_days`.
    minRows: 2,
  },
  v_exec_pii_capture_rate: {
    columns: ['pii_category', 'finding_count', 'percent_of_total'],
    // 1 row per distinct category represented in fixtures (≥ 1).
    minRows: 1,
  },
  v_exec_top_risky_domains: {
    columns: ['domain', 'finding_count'],
    // 3 distinct domains in fixtures (example.com, risky.example.net,
    // bank.example.org). Require ≥ 1 since we LIMIT 10 rows in the
    // test query.
    minRows: 1,
  },
  v_exec_operating_point_distribution: {
    columns: ['operating_point', 'scan_count'],
    // All 3 Operating_Points represented in fixtures.
    minRows: 1,
  },
  v_exec_adoption_trend: {
    columns: ['week_start', 'active_users'],
    // ≥ 1 calendar week present in fixtures.
    minRows: 1,
  },
};

const VIEW_NAMES = Object.keys(VIEW_EXPECTATIONS) as readonly string[];

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

if (!RUN) {
  describe.skip('Athena views integration (RUN_INTEGRATION != 1)', () => {
    test('skipped — set RUN_INTEGRATION=1 to execute', () => {
      // Intentionally empty.
    });
  });
} else {
  describe('Athena views integration', () => {
    let bucket: string;
    let database: string;
    let workgroup: string;
    let kmsKeyArn: string | undefined;
    let region: string;
    let athena: AthenaClient;
    let s3: S3Client;

    beforeAll(async () => {
      bucket = required('E2E_FINDINGS_BUCKET');
      database = required('E2E_GLUE_DATABASE');
      workgroup = required('E2E_ATHENA_WORKGROUP');
      // Optional: override the KMS key the seed objects are encrypted with.
      // When omitted we fall back to the bucket's default SSE-KMS key.
      kmsKeyArn = process.env.E2E_KMS_KEY_ARN;
      region = process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? 'us-east-1';

      athena = new AthenaClient({ region });
      s3 = new S3Client({ region });

      await seedFixtures(s3, bucket, kmsKeyArn);
    }, BEFORE_ALL_TIMEOUT_MS);

    for (const view of VIEW_NAMES) {
      test(
        `${view} executes and returns well-shaped rows`,
        async () => {
          const expected = VIEW_EXPECTATIONS[view];
          const sql = `SELECT * FROM ${database}.${view} LIMIT 10`;
          const rows = await runQuery(athena, sql, workgroup);

          // Athena's GetQueryResults response starts with a header row
          // containing column names, followed by zero or more data rows.
          expect(rows.length).toBeGreaterThanOrEqual(1);

          const header = rows[0];
          expect(header).toEqual(expected.columns);

          const dataRows = rows.slice(1);
          expect(dataRows.length).toBeGreaterThanOrEqual(expected.minRows);

          // Every data row must be the same width as the header.
          for (const row of dataRows) {
            expect(row.length).toBe(expected.columns.length);
          }
        },
        QUERY_TIMEOUT_MS,
      );
    }
  });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function required(name: string): string {
  const v = process.env[name];
  if (!v) {
    throw new Error(
      `Integration test requires env var ${name}. See test/integration/README.md.`,
    );
  }
  return v;
}

/**
 * Convert the fixture findings for a single partition into a Parquet
 * byte buffer. Uses `hyparquet-writer` (same library the extension
 * uses) with Snappy compression and a single row group, so the schema
 * on disk matches what the Glue `findings` table expects.
 */
function encodeFindings(findings: readonly FixtureFinding[]): Uint8Array {
  const columnData = PARQUET_COLUMNS.map((name) => ({
    name,
    data: findings.map((f) => f[name]),
    type: PARQUET_TYPES[name],
  }));

  // Force a single row group by setting rowGroupSize past any realistic
  // batch size; this mirrors `SINGLE_ROW_GROUP_SIZE` in
  // `extension/src/upload/parquet-writer.ts`.
  const arrayBuffer = parquetWriteBuffer({
    columnData,
    rowGroupSize: Number.MAX_SAFE_INTEGER,
  });
  return new Uint8Array(arrayBuffer);
}

/**
 * Seed one Parquet object per partition declared in `FIXTURE_PARTITIONS`.
 * Uses `aws:kms` server-side encryption so the PUT satisfies the
 * findings bucket's `deny s3:PutObject without x-amz-server-side-encryption`
 * bucket policy (Req 8.5).
 */
async function seedFixtures(
  s3: S3Client,
  bucket: string,
  kmsKeyArn: string | undefined,
): Promise<void> {
  const seededAtMs = Date.now();
  let seededRowCount = 0;

  for (const partition of FIXTURE_PARTITIONS) {
    const prefix =
      `year=${partition.year}/month=${partition.month}/day=${partition.day}`;
    const rows = SAMPLE_FINDINGS_BY_PARTITION[prefix];
    if (!rows || rows.length === 0) continue;

    const key = `findings/${prefix}/${seededAtMs}_fixture.parquet`;
    const body = encodeFindings(rows);
    seededRowCount += rows.length;

    await s3.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: body,
        ServerSideEncryption: 'aws:kms',
        ...(kmsKeyArn ? { SSEKMSKeyId: kmsKeyArn } : {}),
      }),
    );
  }

  // Sanity: we must have seeded exactly as many rows as the fixture
  // set declares, otherwise the per-view assertions below will
  // silently degrade.
  if (seededRowCount !== ALL_SAMPLE_FINDINGS.length) {
    throw new Error(
      `Fixture seeding mismatch: wrote ${seededRowCount} rows but fixtures declare ${ALL_SAMPLE_FINDINGS.length}`,
    );
  }
}

/**
 * Run a single Athena query against the given workgroup and return the
 * result rows (including the header row at index 0). Polls
 * `GetQueryExecution` every `POLL_INTERVAL_MS` until the query reaches
 * a terminal state or `QUERY_TIMEOUT_MS` elapses.
 */
async function runQuery(
  athena: AthenaClient,
  sql: string,
  workgroup: string,
): Promise<string[][]> {
  const start = await athena.send(
    new StartQueryExecutionCommand({
      QueryString: sql,
      WorkGroup: workgroup,
    }),
  );
  const queryExecutionId = start.QueryExecutionId;
  if (!queryExecutionId) {
    throw new Error(`StartQueryExecution returned no QueryExecutionId for: ${sql}`);
  }

  const deadline = Date.now() + QUERY_TIMEOUT_MS;
  // Poll until SUCCEEDED, FAILED, or CANCELLED.
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const status = await athena.send(
      new GetQueryExecutionCommand({ QueryExecutionId: queryExecutionId }),
    );
    const state = status.QueryExecution?.Status?.State;
    if (state === 'SUCCEEDED') break;
    if (state === 'FAILED' || state === 'CANCELLED') {
      const reason =
        status.QueryExecution?.Status?.StateChangeReason ?? '(no reason provided)';
      throw new Error(`Athena query ${state}: ${reason}\nSQL: ${sql}`);
    }
    if (Date.now() > deadline) {
      throw new Error(
        `Athena query timed out after ${QUERY_TIMEOUT_MS}ms in state ${state}\nSQL: ${sql}`,
      );
    }
    await sleep(POLL_INTERVAL_MS);
  }

  // Pull all pages of results. For the tiny fixture set a single page
  // is enough, but paginate defensively in case Athena returns
  // short pages.
  const rows: string[][] = [];
  let nextToken: string | undefined;
  do {
    const page = await athena.send(
      new GetQueryResultsCommand({
        QueryExecutionId: queryExecutionId,
        NextToken: nextToken,
      }),
    );
    for (const r of page.ResultSet?.Rows ?? []) {
      rows.push((r.Data ?? []).map((d) => d.VarCharValue ?? ''));
    }
    nextToken = page.NextToken;
  } while (nextToken);

  return rows;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
