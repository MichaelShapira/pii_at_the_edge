# PII Detection — CDK Infrastructure

AWS CDK (TypeScript) application that provisions the backend for the PII
detection Chrome extension.

## Stacks

- `StorageStack` — KMS key, findings S3 bucket, Glue database (task 27.1+).
- `CognitoStack` — User pool, user pool client, identity pool, initial admin
  user (task 28.1+).
- `AnalyticsStack` — Athena workgroup, Glue table, saved queries / views
  (task 29.1+).

Stacks are wired together in `bin/app.ts` (task 30.1).

## Commands

```bash
npm install       # install dependencies
npm run build     # type-check with tsc
npm run synth     # cdk synth
npm test          # run Vitest snapshot + cdk-nag assertions
npm run deploy    # cdk deploy --all
```

## Testing

- **Snapshot tests** (`@aws-cdk/assertions`) — resource-shape assertions for
  each stack.
- **cdk-nag** (`AwsSolutionsChecks`) — security posture checks; the build
  fails on any un-suppressed finding. Suppressions are inline and justified.

See the design doc (`.kiro/specs/pii-detection-chrome-extension/design.md`)
for the full architecture.
