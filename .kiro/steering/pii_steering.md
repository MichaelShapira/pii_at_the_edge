---
inclusion: always
---

# PII Detection Chrome Extension — Project Steering

Engineering rules specific to this repo. Follow these whenever touching `privacy/extension/` or `privacy/infra/`.

## Kiro agent rules
- **Execution and Code Writing**: Use main agent only. Avoid using sub agents

## Stack and Tooling

- **Language**: TypeScript everywhere (extension + CDK).
- **Extension build**: Vite + `@crxjs/vite-plugin`, Manifest V3.
- **Unit / property tests**: Vitest + `fast-check`. Every property test runs **≥ 100 iterations** (`{ numRuns: 100 }`) and maps 1:1 to a numbered Correctness Property in `design.md`.
- **E2E**: Playwright against LocalStack S3 (never real AWS).
- **CDK tests**: `@aws-cdk/assertions` snapshot tests + `cdk-nag` (AwsSolutions pack). Any `NagSuppressions` must be justified inline.
- **Package manager**: npm (workspaces rooted at `privacy/extension/` and `privacy/infra/`).

## Repo Layout (authoritative)

```
privacy/
├── extension/                         # Chrome Extension (MV3)
│   ├── manifest.json
│   └── src/
│       ├── background/                # service worker, policy client, accumulate buffer, SW shims
│       ├── content/                   # content script, DOM extractor, redaction, triggers
│       │   ├── dom/ model/ triggers/
│       ├── offscreen/                 # WebGPU inference lives HERE, not in SW or content script
│       ├── popup/ options/
│       ├── upload/                    # parquet, s3 uploader, offline queue, partition path
│       ├── auth/                      # PKCE client, token store, staleness
│       └── shared/                    # finding, settings, messages, scan-policy
└── infra/                             # CDK app
    ├── bin/app.ts                     # order: Storage → Cognito → Analytics → Policy
    └── lib/
        ├── storage-stack.ts  cognito-stack.ts  analytics-stack.ts  policy-stack.ts
        └── constructs/                # initial-user, athena-view
```

Do not invent new top-level directories. New modules go in the matching subfolder.

## MV3 Service Worker Rules (hard requirements)

1. **No dynamic `import()`** anywhere in `src/background/` or `src/upload/`. ServiceWorkerGlobalScope disallows it per the HTML spec. Use static imports at the top of the file. This applies to `parquet-writer.ts` specifically — `hyparquet-writer` must be statically imported.
2. **DOM shims first**: `src/background/service-worker.ts` must import `./sw-shims` **before any AWS SDK code**. The shims install `globalThis.DOMParser`, `Node`, `window`, `document`. Without them the AWS SDK's XML deserializer throws on S3 error envelopes.
3. **No WebGPU in the SW** — `navigator.gpu` is not available. All inference belongs in `src/offscreen/`.
4. **No CDN fetches** — extension CSP blocks them. ONNX runtime WASM files are bundled under `assets/` and referenced via `ort.env.wasm.wasmPaths = { wasm: chrome.runtime.getURL(...) }` **as an object, not a string** (string form triggers a dynamic CDN import).

## Inference (offscreen document)

- Model: `openai/privacy-filter` via `@huggingface/transformers`, `pipeline('token-classification', ..., { device: 'webgpu', dtype: 'q4' })`.
- Lifecycle: SW calls `chrome.offscreen.createDocument` lazily on first scan, reuses the document across scans.
- Operating point → Viterbi bias (the only valid mapping):
  - `high_precision: +2.0`
  - `balanced: 0.0`
  - `high_recall: -2.0`
- Text over 128k tokens is chunked by `src/content/model/chunker.ts` with a 4-char/token estimator. Chunks must partition the input and preserve global offsets.

## Identity, Auth, and `user_id`

- **`user_id` is the Cognito Identity Pool identity ID** (`us-east-1:<uuid>`), **not** the User Pool `sub`. The IAM policy variable `${cognito-identity.amazonaws.com:sub}` resolves to the identity ID at runtime.
- The content script leaves `user_id = ''`. The **service worker patches `user_id` from `creds.identityId`** before Parquet serialization. Never populate `user_id` from the content script or from the User Pool sub.
- `AwsCreds` must expose `identityId` alongside `accessKeyId`, `secretAccessKey`, `sessionToken`, `expiration`.
- Token staleness: `isStale(now, expiresAt) === now >= expiresAt - 300_000` (5-minute buffer). Don't tune this constant without updating Property 10.
- Tokens are encrypted at rest with **AES-GCM**, key derived via **HKDF-SHA256** over `chrome.runtime.id` + a per-install random salt persisted once in `storage.local`.

## S3 Upload Rules

- Every `PutObjectCommand` MUST include `ServerSideEncryption: 'aws:kms'` and a non-empty `SSEKMSKeyId`. The bucket policy denies unencrypted PUTs — unencrypted uploads will 403.
- Partition key format (exact): `findings/year=YYYY/month=MM/day=DD/user_id=<identityId>/<epochMs>_<uuid>.parquet`. Components derive from the finding's `scan_timestamp` in UTC.
- File name: `${scan_timestamp_epoch_ms}_${crypto.randomUUID()}.parquet`.
- Error handling (do not deviate):
  - **401** → clear tokens, prompt re-auth.
  - **403** → **do NOT clear tokens**. Enqueue for retry. 403 means IAM denial, not credential revocation. Clearing tokens on 403 caused a race that wiped fresh tokens when a stale empty-`user_id` queued item uploaded.
  - **5xx / network / `RequestTimeout` / `ThrottlingException`** → exponential backoff `2s, 4s, 8s` ± 25% jitter, max 3 retries.
- **3-second per-tab upload dedup window** in the SW. Popup still shows all results; only the first upload per window is sent.
- Offline queue is capped at **50** entries in `chrome.storage.local` keyed `queue:<epoch>_<uuid>`. When full, pause new scans and emit a single warning notification.
- At drain time, purge queued items whose S3 key has an empty `user_id=` segment (stale pre-sign-in items). Call `drainQueue()` on sign-in.

## Settings and Triggers (defaults)

Settings live in `chrome.storage.sync` with automatic fallback to `chrome.storage.local` on `chrome.runtime.lastError`. On fallback, notify the user.

| Setting | Default |
|---|---|
| All 8 PII categories | enabled |
| `operatingPoint` | `balanced` |
| `redaction.enabled` | `false` |
| `redaction.maskingCharacter` | `*` |
| `redaction.alsoRedactInputFields` | `false` |
| `triggers.icon_click` | `true` (non-configurable) |
| `triggers.enter_key` | `false` |
| `triggers.context_menu` | `true` |
| `triggers.keyboard_shortcut` | `true` (default binding `Ctrl+Shift+P`) |
| `triggers.form_submit` | `false` |
| `upload.autoUpload` | `true` |
| `upload.backgroundScan` | `false` |

- `navigation` and `accumulate` policy triggers are **gated by `upload.backgroundScan === true`**. Never auto-scan without this opt-in.
- Trigger coalescing window is **500 ms**. Events within the same maximal cluster produce one scan.

## Redaction Invariants

- **Length-preserving**: `mask(s, ch).length === s.length`, every char equals `ch`.
- **Editable_Field opt-in**: do not mutate `<input>` / `<textarea>` / `contenteditable` unless `alsoRedactInputFields === true`.
- **Capture `matched_text` before mutating** — `matched_text` must always be the pre-redaction span.
- **Zero network egress** from the redaction path — no `fetch`, `XMLHttpRequest`, `sendBeacon`, or WebSocket calls.
- **Undo is identity** on visible text. Session undo stack lives in memory only.

## Parquet Schema (10 columns, exact order)

`finding_id`, `user_id`, `scan_timestamp`, `source_url`, `page_title`, `pii_category`, `matched_text`, `confidence_score`, `operating_point`, `extension_version`.

Use `hyparquet-writer` for write, `hyparquet` for read, Snappy compression, single row group. Round-trip must be deep-equal across all 10 columns.

## CDK Rules

- **Four stacks, in order**: Storage → Cognito → Analytics → Policy. Don't collapse them.
- **IAM scope for authenticated role** uses wildcard date partitions:
  `arn:aws:s3:::<findings-bucket>/findings/year=*/month=*/day=*/user_id=${cognito-identity.amazonaws.com:sub}/*`
- Storage stack: customer-managed KMS CMK (alias `alias/pii-findings`), versioned bucket, SSE-KMS, block-all-public-access, 30-day Intelligent-Tiering transition, separate access-log bucket, bucket policy denying unencrypted PUTs.
- Analytics stack: **partition projection is the default** (year integer 2024–2099, month/day, user_id injected). Glue crawler ships disabled as a fallback only.
- Athena workgroup: encrypted results, **1 GB per-query scan cap**.
- Athena views are created via `AwsCustomResource` (`lib/constructs/athena-view.ts`) running `CREATE OR REPLACE VIEW` on every CREATE/UPDATE lifecycle event.
- Initial user: `michshap` with temporary password `Welcome@!`, `MessageAction: SUPPRESS`, `UsernameExistsException` treated as success.
- Policy stack: DynamoDB `pii-scan-policies` (PK `urlPattern`, PAY_PER_REQUEST, PITR enabled), Lambda behind API Gateway with Cognito User Pool authorizer, Lambda IAM scoped to `dynamodb:GetItem`/`Query` on that table only.

## Correctness Properties

Each property in `design.md` (Properties 1–19) has a corresponding fast-check test under the module it validates. When editing a file that a property covers, re-read the property and keep the test green. Don't delete or weaken properties without updating `design.md` and surfacing the change.

## Testing Workflow

- Run tests with `npm test` in `privacy/extension/` or `privacy/infra/`. Default to `vitest --run` (no watch mode).
- Property tests must not be marked `.skip` or have `numRuns` reduced below 100.
- CDK changes require updating snapshots via `vitest --run -u` and eyeballing the diff.
- Optional sub-tasks in `tasks.md` are marked with `*` — do not implement them unless explicitly asked.

## Inclusive Language

Do not use `master`/`slave`, `whitelist`/`blacklist`, `whiteday`/`blackday`. Use `primary`/`replica`, `allowlist`/`denylist`, `allowed`/`blocked` day.

## What Not to Do

- Don't add dynamic `import()` in the SW or upload modules.
- Don't call `navigator.gpu` outside the offscreen document.
- Don't populate `user_id` in the content script.
- Don't clear tokens on S3 403.
- Don't fetch model files or WASM runtime from a CDN.
- Don't bypass the `backgroundScan` opt-in for auto-triggers.
- Don't reduce property-test `numRuns` below 100.
- Don't create CR titles or commits that leak `matched_text` or real PII from fixtures.
