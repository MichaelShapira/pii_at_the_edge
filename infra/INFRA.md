# PII Detection — AWS Infrastructure

Reference for the CDK app under `infra/`. Tells you what gets deployed,
what it's used for, and how to operate it day-to-day — especially the
DynamoDB scan-policy table, which is where the knobs live.

## Stacks, in deploy order

```
PiiStorage  →  PiiCognito  →  PiiAnalytics  →  PiiPolicy
```

Order is enforced via `addDependency` in `bin/app.ts`. `PiiCognito` reads
the bucket + KMS ARNs from `PiiStorage`; `PiiAnalytics` reads the bucket
name; `PiiPolicy` reads the User Pool from `PiiCognito`.

Deploy everything:

```bash
cd infra
npm run synth                                   # CloudFormation only
INITIAL_USER_EMAIL=you@example.com npm run deploy
```

Single stack:

```bash
npx cdk deploy PiiStorage
npx cdk deploy PiiPolicy --parameters PiiCognito:InitialUserEmail=…
```

Outputs land as CFN exports and print to stdout after deploy. Copy them
into `extension/.env` (see `extension/.env.example`) and rebuild the
extension bundle to pick them up.

---

## PiiStorage — where findings live

Resources:

- **KMS CMK** `alias/pii-findings`, rotation enabled. Used by the bucket
  for SSE-KMS and by the authenticated role's IAM policy for
  `kms:GenerateDataKey`.
- **Findings bucket** — versioned, SSE-KMS, block-all-public-access,
  TLS-only, access-logged, 30-day transition to Intelligent-Tiering.
  Bucket policy denies any `PutObject` that isn't SSE-KMS under the
  CMK.
- **Access-log bucket** — SSE-S3, no logging on itself (prevents the
  infinite-logging loop).

Used by:
- Extension service worker → `PutObjectCommand` with
  `ServerSideEncryption: 'aws:kms'` and `SSEKMSKeyId: <CMK ARN>`.
- Athena (via `PiiAnalytics`) for read-side analytics.

Outputs:
- `FindingsBucketName`, `FindingsBucketArn`, `FindingsKeyArn`.

---

## PiiCognito — who can upload

Resources:

- **User Pool** — email sign-in, self-registration disabled, MFA
  optional, 10-char password policy with complexity rules.
- **User Pool Client** — public (no secret), Authorization Code + PKCE,
  scopes `openid email profile`, token revocation enabled.
- **Hosted UI domain** — `pii-detection-<account>` by default.
- **Identity Pool** — no unauthenticated identities; the User Pool is
  the only IdP.
- **Authenticated role** — `s3:PutObject` on
  `arn:aws:s3:::<findings-bucket>/findings/year=*/month=*/day=*/*`,
  conditioned on `s3:x-amz-server-side-encryption = aws:kms`, plus
  `kms:GenerateDataKey` / `kms:Encrypt` on the findings CMK.
- **`InitialUser` custom resource** — creates the admin user
  (`michshap` by default). The temporary password is supplied at
  deploy time via the `InitialUserTemporaryPassword` NoEcho parameter
  (never committed to source). The user is required to change it on
  first sign-in. Idempotent (treats `UsernameExistsException` as success).

CloudFormation parameters:

| Parameter | Purpose |
|---|---|
| `InitialUserEmail` | Email address for the seeded admin user. |
| `InitialUserTemporaryPassword` | Temporary password for the seeded admin user. `NoEcho: true` — never appears in `describe-stacks`, CDK diff output, or CloudTrail. Must satisfy the user-pool password policy (10+ chars, upper, lower, digit, symbol). User is forced to change it on first sign-in. |
| `CallbackUrl` | PKCE redirect URL registered on the User Pool Client. Use `https://<extension-id>.chromiumapp.org/` for Chrome extensions. Persists across deploys — once set, subsequent `cdk deploy PiiCognito` runs keep the value unless you pass a new `--parameters CallbackUrl=…`. |

Note on S3 scope: `user_id` is a **column inside each Parquet file**,
not a partition key. The IAM resource covers the date-partitioned
prefix only. This is intentional — the extension's partition builder
(`extension/src/upload/partition-path.ts`) produces date-only keys, and
Athena reads `user_id` from the file contents.

Used by:
- Extension PKCE client (`signIn`, `refreshIfStale`, `signOut`,
  `GetCredentialsForIdentity`).
- Policy API Gateway authorizer (`PiiPolicy`).
- Demo page `/demo-link` authorizer (`PiiPolicy`).

Outputs:
- `UserPoolId`, `UserPoolClientId`, `IdentityPoolId`, `CognitoDomain`.

---

## PiiAnalytics — how findings are queried

Resources:

- **Glue database** `pii_findings_db`.
- **Glue external table** `findings`, pointing to
  `s3://<findings-bucket>/findings/`. Partitioned by `year/month/day`
  via **partition projection** (no crawler needed at query time).
  `user_id` is a regular column.
- **Athena workgroup** `pii-findings-workgroup` with encrypted results
  and a **1 GiB per-query scan cap** (`bytesScannedCutoffPerQuery`).
- **Query-results bucket** — SSE-S3, 30-day expiration.
- **Disabled-by-default Glue crawler** — fallback only. No schedule.
  Run `aws glue start-crawler --name pii-findings-crawler` if
  projection ever proves insufficient.
- **10 Athena views** created via `AthenaView` custom resource.

Table partitioning is **date-only**. Storage location template:

```
s3://<bucket>/findings/year=${year}/month=${month}/day=${day}/
```

Storage layout (what the extension writes):

```
findings/year=YYYY/month=MM/day=DD/<epoch_ms>_<uuid>.parquet
```

Parquet schema (column order matters — must match
`extension/src/shared/finding.ts`):

| # | Column | Type |
|---|---|---|
| 1 | `finding_id` | string |
| 2 | `user_id` | string |
| 3 | `scan_timestamp` | string |
| 4 | `source_url` | string |
| 5 | `page_title` | string |
| 6 | `pii_category` | string |
| 7 | `matched_text` | string |
| 8 | `confidence_score` | double |
| 9 | `operating_point` | string |
| 10 | `extension_version` | string |

### Auditor / SecOps views

| View | Purpose |
|---|---|
| `v_findings_by_category` | Count of findings grouped by category × URL, descending. |
| `v_findings_by_user` | Per-user finding count + distinct source URL count. |
| `v_high_confidence_findings` | All findings with `confidence_score > 0.95`. |
| `v_findings_timeline` | Daily count by (year, month, day, category). |
| `v_secret_and_account_findings` | Rapid triage: everything flagged `secret` or `account_number`. |

### Executive views

| View | Purpose |
|---|---|
| `v_exec_total_scans` | All-time + last-30-days: scans, findings, users. |
| `v_exec_pii_capture_rate` | Each category's share of total findings. |
| `v_exec_top_risky_domains` | Top 20 source-URL domains by finding count. |
| `v_exec_operating_point_distribution` | Scans per `operating_point`. |
| `v_exec_adoption_trend` | Distinct active users per calendar week (`date_trunc('week', …)`). |

Run any view from the Athena console (workgroup =
`pii-findings-workgroup`) or from the CLI:

```bash
aws athena start-query-execution \
  --query-string "SELECT * FROM pii_findings_db.v_findings_by_category LIMIT 20" \
  --work-group pii-findings-workgroup
```

Outputs:
- `GlueDatabaseName`, `AthenaWorkgroupName`, `AthenaResultsBucketName`.

---

## PiiPolicy — org scan-policy subsystem + demo page

This is the part most operators care about day to day.

Resources:

- **DynamoDB table `pii-scan-policies`** — partition key `urlPattern`
  (String), PAY_PER_REQUEST, point-in-time recovery on, AWS-managed KMS.
- **Lambda `PolicyFn`** (Node.js 20) — single entry point:
  `GET /policy?url=<full-url>`. Scans the table for enabled rows and
  returns the **most specific match** (longest `urlPattern` that the
  URL contains, after stripping a leading `*.`). If `url=__list_all__`,
  returns every row including disabled ones.
- **Lambda `DemoFn`** (Node.js 20) — serves the `/demo-link` (signed
  URL minter, Cognito-authorized) and `/demo` (public HTML, token-
  verified) endpoints. Asset at `infra/lib/demo-fn/` (handler +
  `demo.html` bundled together).
- **Secrets Manager secret `DemoSigningSecret`** — 48-char HMAC-SHA256
  key used to sign short-lived `/demo` URLs (10 min TTL). Rotating it
  invalidates every outstanding link.
- **API Gateway REST API** — stage `prod`, throttled 100 rps / 50 burst,
  CloudWatch access logs on. Cognito User Pool authorizer on `GET
  /policy` and `GET /demo-link`; `GET /demo` is public but its Lambda
  enforces an HMAC + TTL check. OPTIONS is unauth (CORS preflight).
- **4 seeded policies** + **1 seeded demo-page policy** via
  `AwsCustomResource` (conditional put, so re-deploys don't clobber
  changes).

Used by:
- Extension service worker (`PolicyClient`) on every scan to decide
  whether to auto-scan and how to buffer for chat apps.
- Extension popup/options **Open test page** button, which mints and
  opens a signed `/demo` URL via `/demo-link`.

Outputs:
- `PolicyApiUrl`, `PolicyTableName`, `DemoLinkUrl`, `DemoPageSeedPattern`.

### Demo page

A standalone HTML page that exercises every scan trigger the extension
supports. Six sections, each prepopulated with synthetic PII across all
8 categories:

1. **Toolbar icon click** — inline prose with email, phone, address,
   DOB, account number.
2. **Enter key** — editable `<input>` seeded with a sentence containing
   a name and phone.
3. **Context menu** — prose with SSN, address, DOB.
4. **Keyboard shortcut** — prose with an address + a fake AWS access
   key.
5. **Form submit** — five fields (name, email, phone, DOB, address) and
   a notes `<textarea>`, all prefilled.
6. **Chat-style `accumulate` section** — WhatsApp/Slack-style bubbles
   with 6 prepopulated messages (names, emails, phones, an address, two
   fake AWS keys, a URL, an IP). Live compose area with Enter-to-send.

The demo page URL is registered in `pii-scan-policies` with
`trigger=accumulate`, `accumulateWindowMinutes=1`, `accumulateMaxChars=2000`
so the chat section flushes quickly during testing.

**Auth flow** (two-step because browsers can't attach `Authorization`
to plain tab navigations):

1. Caller sends `GET /demo-link` with the Cognito ID token in
   `Authorization`. Cognito authorizer enforces sign-in.
2. Lambda returns `{ url, expiresAt }` where `url` is
   `/demo?t=<b64(expiso)>&s=<b64(hmac(t))>`.
3. Caller opens `url` in a new tab. The `/demo` Lambda validates HMAC
   + expiry and serves HTML.

Try it from curl (same ID token the extension uses):

```bash
# Get a signed URL
curl -s -H "Authorization: <id-token>" \
  "https://<api-id>.execute-api.us-east-1.amazonaws.com/prod/demo-link" | jq .

# Response: { "url": "https://<api-id>.../prod/demo?t=...&s=...", "expiresAt": "..." }
# Open `url` in a browser.
```

From the extension: **Options → Test Page** → paste the `DemoLinkUrl`
output → **Open test page** (or use the popup's button). The service
worker attaches the ID token automatically.

### DynamoDB item shape

All fields other than `urlPattern`, `trigger`, and `enabled` are
optional.

| Field | Type | Notes |
|---|---|---|
| `urlPattern` (PK) | String | Hostname or `*.hostname`. Example: `web.whatsapp.com`, `*.salesforce.com`. |
| `trigger` | String | `manual` · `navigation` · `form_submit` · `accumulate` |
| `enabled` | Boolean | Master on/off. Disabled rows are hidden from `GET /policy?url=…`. |
| `accumulateWindowMinutes` | Number | For `accumulate`. Minutes of inactivity before flushing the buffer. |
| `accumulateMaxChars` | Number | For `accumulate`. Flush when the buffer exceeds this size. |
| `categories` | List&lt;String&gt; | Override the user's enabled categories for this URL. |
| `operatingPoint` | String | Override the user's `operating_point` for this URL. |
| `description` | String | Human-readable note, surfaced in the options page. |

Trigger semantics:

- `manual` — no auto-scan; only user-initiated triggers run. Same as the
  built-in default when no matching policy exists.
- `navigation` — auto-scan once per page load. Good for CRM/email where
  the data is already rendered when the page finishes loading.
- `form_submit` — auto-scan on form submit / Enter key in editable
  fields. Good for traditional forms.
- `accumulate` — buffer Enter-key text per tab; flush (and scan) after
  `accumulateMaxChars` or `accumulateWindowMinutes` of inactivity. The
  only trigger appropriate for chat apps.

Both `navigation` and `accumulate` are **gated client-side** by the
user's `settings.upload.backgroundScan` toggle (default off). A policy
alone can't force background scanning; the user has to opt in.

### Seeded rows (created on first deploy, skipped on subsequent ones)

| `urlPattern` | `trigger` | Window | Notes |
|---|---|---|---|
| `web.whatsapp.com` | `accumulate` | 5 min / 10 000 chars | WhatsApp Web |
| `app.slack.com` | `accumulate` | 5 min / 10 000 chars | Slack |
| `*.salesforce.com` | `navigation` | — | Salesforce |
| `mail.google.com` | `navigation` | — | Gmail |
| `<api-id>.execute-api.<region>.amazonaws.com/prod/demo` | `accumulate` | 1 min / 2 000 chars | Demo test page (`DemoPageSeedPattern` output) |

### Adding, editing, deleting policies

Seeds only run on **create**. Day-to-day operations are on you — write
to the table directly. Items are small, reads are cheap, and the
Lambda's 15-minute client-side cache means you won't accidentally DOS
anything.

Add a policy:

```bash
aws dynamodb put-item \
  --table-name pii-scan-policies \
  --item '{
    "urlPattern":    {"S": "*.workday.com"},
    "trigger":       {"S": "navigation"},
    "enabled":       {"BOOL": true},
    "description":   {"S": "Workday: scan on page load (HR data)"}
  }'
```

Disable a policy without deleting it:

```bash
aws dynamodb update-item \
  --table-name pii-scan-policies \
  --key '{"urlPattern": {"S": "*.workday.com"}}' \
  --update-expression "SET enabled = :f" \
  --expression-attribute-values '{":f": {"BOOL": false}}'
```

Delete a policy:

```bash
aws dynamodb delete-item \
  --table-name pii-scan-policies \
  --key '{"urlPattern": {"S": "*.workday.com"}}'
```

List everything (same data the options page uses):

```bash
aws dynamodb scan --table-name pii-scan-policies --output table
```

Notes:
- Clients cache for 15 minutes. Changes appear extension-side within
  that window. Users can force-refresh by opening the options page
  and hitting **Load policies**.
- Disabled rows are visible only to `__list_all__` (options page);
  regular `GET /policy?url=…` calls skip them.
- Pattern matching is substring-based after stripping `*.` — prefer
  hostnames, not full URLs, for `urlPattern`.

### Calling the API manually

```bash
# Get the deployed URL
aws cloudformation describe-stacks \
  --stack-name PiiPolicy \
  --query "Stacks[0].Outputs[?OutputKey=='PolicyApiUrl'].OutputValue" \
  --output text

# Hit it (needs a valid Cognito ID token as Bearer)
curl -H "Authorization: $ID_TOKEN" \
  "https://xxxx.execute-api.us-east-1.amazonaws.com/prod/policy?url=https://web.whatsapp.com/"
```

The Lambda handles CORS preflight itself; no extra infrastructure
needed.

---

## Operational runbook

### Verifying a deploy

```bash
# All stacks healthy?
aws cloudformation list-stacks \
  --stack-status-filter CREATE_COMPLETE UPDATE_COMPLETE \
  --query "StackSummaries[?starts_with(StackName, 'Pii')].StackName"

# Seeds populated?
aws dynamodb scan --table-name pii-scan-policies --select COUNT
# Expect Count >= 4 after first deploy

# Athena table reachable?
aws athena start-query-execution \
  --query-string "SELECT COUNT(*) FROM pii_findings_db.findings" \
  --work-group pii-findings-workgroup
```

### Rotating the initial-user password

CloudFormation won't replace `InitialUser` after the first deploy, so
the `InitialUserTemporaryPassword` parameter is bootstrap-only —
re-deploying with a new value does NOT rotate the actual Cognito
password. Rotate via the Cognito API instead:

```bash
aws cognito-idp admin-set-user-password \
  --user-pool-id <UserPoolId> \
  --username michshap \
  --password '<new-strong-password>' \
  --permanent
```

### Rotating the demo signing secret

Regenerate the Secrets Manager secret to invalidate every outstanding
`/demo` URL:

```bash
aws secretsmanager rotate-secret --secret-id <DemoSigningSecret ARN>
```

Or trigger a fresh value via CDK by redeploying with a manual override
of the secret (e.g., replace the `new secretsmanager.Secret(...)`
resource with a fresh logical ID). The signing key is only used to
issue short-lived demo links; rotation is low-risk.

### Updating the Cognito callback URL

`CallbackUrl` is a CFN parameter on `PiiCognito`. Update it with:

```bash
npx cdk deploy PiiCognito \
  --parameters InitialUserEmail=you@example.com \
  --parameters CallbackUrl=https://<new-extension-id>.chromiumapp.org/
```

The value persists across deploys. If you ever run `cdk deploy
PiiCognito` *without* passing `--parameters CallbackUrl=…`, the
existing parameter value is retained — you cannot accidentally revert
to the placeholder default unless you manually clear the parameter.

### Force-refreshing Athena partitions

Partition projection resolves at query time, so no `MSCK REPAIR` is
needed. If a query returns fewer rows than expected, check that the S3
prefix actually contains `year=YYYY/month=MM/day=DD/` — not
`year=YYYY-MM-DD/` or some other shape. The date partitions are
4-digit year, 2-digit month, 2-digit day, matching the Glue projection
config in `lib/analytics-stack.ts`.

### Cleaning up

```bash
npx cdk destroy --all
```

Every stack's removal policy is `DESTROY` (with `autoDeleteObjects` on
buckets), so tear-down is clean for dev environments. For production,
flip `RemovalPolicy.RETAIN` on the findings bucket + CMK + DynamoDB
table before destroy.

---

## Tests

```bash
cd infra
npm test            # Vitest — snapshot + shape tests; runs without AWS.

# Live Athena integration test (requires a real deploy + AWS creds):
RUN_INTEGRATION=1 \
E2E_FINDINGS_BUCKET=<FindingsBucketName> \
E2E_GLUE_DATABASE=pii_findings_db \
E2E_ATHENA_WORKGROUP=pii-findings-workgroup \
npm test
```

See `test/integration/README.md` for the full integration workflow.

---

## Related

- `../extension/` — the Chrome Extension that produces findings and
  consumes this infrastructure.
- `../.kiro/specs/pii-detection-chrome-extension/design.md` —
  architectural rationale, especially the offscreen-document +
  partition-projection decisions.
- `../.kiro/steering/pii_steering.md` — rules that apply to the CDK
  code (stack order, SSE-KMS-on-every-PUT, partition projection
  defaults, etc.).
