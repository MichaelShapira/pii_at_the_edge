# Athena views integration test

Exercises the 10 Athena views provisioned by `AnalyticsStack` against a
deployed AWS environment (or LocalStack). For each view, the suite seeds
fixture Parquet files into the findings bucket, runs
`SELECT * FROM <db>.<view> LIMIT 10` via `StartQueryExecution`, polls
`GetQueryExecution` until success, and asserts both the column shape
and a minimum row count.

Requirements validated: 10.1–10.5 (auditor/SecOps views) and
11.1–11.5 (executive views).

The suite self-skips unless `RUN_INTEGRATION=1` is set, so
`npm run test` in `infra/` stays green without a deployed stack.

## Prerequisites

- A deployed `StorageStack` + `AnalyticsStack` (or a LocalStack service
  exposing S3, Glue, Athena, and KMS).
- AWS credentials on the default chain with permission to `PutObject`
  to the findings bucket and `StartQueryExecution` against the
  workgroup.

## Local run

```bash
# 1. Deploy the stacks, or start LocalStack.
npm run deploy     # or: docker run -p 4566:4566 localstack/localstack

# 2. Point the suite at the deployed resources.
export E2E_FINDINGS_BUCKET=pii-findings-<account>-<region>
export E2E_ATHENA_WORKGROUP=pii-findings-workgroup
export E2E_GLUE_DATABASE=pii_findings_db
# Optional: override the KMS key used when seeding fixture objects.
# Defaults to the bucket's configured default key.
export E2E_KMS_KEY_ARN=arn:aws:kms:us-east-1:PLACEHOLDER:key/PLACEHOLDER
# Optional: AWS region (defaults to AWS_REGION / AWS_DEFAULT_REGION / us-east-1).
export AWS_REGION=us-east-1

# 3. Run only the integration suite.
RUN_INTEGRATION=1 npx vitest --run test/integration
```

Expect ~1–2 minutes for a cold run (each Athena query can take several
seconds; the first query after a workgroup has been idle can take
tens of seconds).

## What it seeds

See `fixtures.ts` for the full sample set. In short:

- 8 rows across 2 calendar days (`2025-02-14` and `2025-02-15`).
- 3 distinct users (`test-user-a`, `test-user-b`, `test-user-c`).
- All 8 `pii_category` values represented.
- All 3 `operating_point` values represented.
- Confidence scores on both sides of the 0.95 threshold used by
  `v_high_confidence_findings`.

Each partition is written as a single `<epochMs>_fixture.parquet`
object with SSE-KMS (so the bucket's
`deny PutObject without x-amz-server-side-encryption` policy is satisfied).

## Cleanup

The test does not delete seeded objects. Remove them with:

```bash
aws s3 rm "s3://${E2E_FINDINGS_BUCKET}/findings/year=2025/" --recursive
```
