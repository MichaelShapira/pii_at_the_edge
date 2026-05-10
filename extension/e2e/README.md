# End-to-end tests (Playwright + LocalStack)

Driven by `../playwright.config.ts`. These specs load the unpacked
extension from `../dist/` into real Chromium, scan a seeded fixture page,
and verify that a Parquet object lands in a LocalStack S3 bucket under the
expected partition key (Requirements 1.1, 4.1, 4.3, 6.1, 6.2).

Specs self-skip unless `RUN_E2E=1` is set, so CI stays green until a
LocalStack service is wired up.

## Local run

```bash
# 1. Start LocalStack (S3 + KMS).
docker run --rm -p 4566:4566 localstack/localstack

# 2. Seed the findings bucket + KMS key.
awslocal s3 mb s3://pii-findings-local
awslocal kms create-key --description "pii-findings e2e"

# 3. Point the suite at LocalStack.
export LOCALSTACK_ENDPOINT=http://localhost:4566
export E2E_FINDINGS_BUCKET=pii-findings-local
export RUN_E2E=1

# 4. Build + run (wrapped by `npm run e2e`).
npm run build && npx playwright test
```
