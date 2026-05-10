# Design Document

## Overview

The PII Detection Chrome Extension detects Personally Identifiable Information (PII) in web page text using the `openai/privacy-filter` token-classification model, served in-browser via Transformers.js with WebGPU (WASM fallback). Detected spans are optionally redacted in the DOM, serialized as Parquet, and uploaded to an Amazon S3 findings bucket for querying via Amazon Athena.

The solution has two deliverables:

1. **Chrome Extension (Manifest V3)** — A local-first client that performs inference, redaction, auth, and upload entirely in the browser.
2. **AWS CDK project** — Provisions Cognito, KMS-encrypted S3, Glue/Athena, and a DynamoDB-backed org scan-policy API.

Key design principles:

- **Local inference, minimal egress** — Model weights and page text stay on-device; only structured findings are uploaded.
- **Least privilege** — The Identity Pool role scopes `s3:PutObject` to `findings/year=*/month=*/day=*/user_id=${cognito-identity.amazonaws.com:sub}/*` with SSE-KMS enforced.
- **Encryption everywhere** — KMS CMK-backed SSE for S3, AES-GCM for at-rest token storage, TLS for all AWS calls.
- **Enterprise-ready** — Org admins define per-URL scan policies in DynamoDB served via a Cognito-protected API Gateway endpoint.

## Architecture

### Component Responsibilities

| Component | Responsibility |
|---|---|
| Service worker | Orchestrates scan requests, manages auth tokens, coordinates Parquet writes and S3 uploads, manages offline queue, polls org scan policy, handles navigation/accumulate triggers. |
| Content script | Extracts DOM text, performs redaction, dispatches scan triggers. Sends typed text to SW for accumulate-policy tabs. |
| Offscreen document | Runs `openai/privacy-filter` via Transformers.js + WebGPU. Receives text from SW, returns spans. |
| Popup | Shows findings counts, upload telemetry (Uploaded/Queued/Failed), "View findings in S3" button, Sign in/out. |
| Options page | Settings_Panel: categories, operating point, redaction, triggers, upload toggle, background-scan toggle. |
| PKCE auth client | Drives `chrome.identity.launchWebAuthFlow`, handles code exchange, refresh, and `GetCredentialsForIdentity`. Returns `identityId` alongside AWS creds. |
| Policy client | Polls `GET /policy?url=<url>` with Cognito ID token; caches 15 min per URL. |
| Accumulate buffer | Per-tab text buffer for chat apps; flushes on inactivity or size limit. |
| CDK stacks | Storage, Cognito, Analytics, Policy. |

## Extension Package Layout

```
extension/
  manifest.json
  src/
    background/
      service-worker.ts          // orchestrator, upload, policy, accumulate
      policy-client.ts           // GET /policy with 15-min cache
      accumulate-buffer.ts       // per-tab text buffer for chat apps
    content/
      content-script.ts
      dom/text-extractor.ts
      dom/redaction-engine.ts
      model/privacy-filter.ts
      model/chunker.ts
      model/operating-points.ts
      triggers/scan-trigger.ts   // also sends accumulate/text messages
    offscreen/
      offscreen.html
      offscreen.ts               // WebGPU inference via Transformers.js
    popup/
      popup.html, popup.ts       // counts + upload telemetry + S3 button
    options/
      options.html, options.ts   // Settings_Panel + upload/background toggles
    upload/
      parquet-writer.ts          // static imports (no dynamic import() in SW)
      s3-uploader.ts             // 401-only token clear (not 403)
      offline-queue.ts
      partition-path.ts
      file-name.ts
    auth/
      pkce-client.ts             // returns identityId in AwsCreds
      token-store.ts
      staleness.ts
    shared/
      finding.ts
      settings.ts                // includes upload.autoUpload + upload.backgroundScan
      messages.ts                // includes AccumulateText, UploadStatus, StatusRefresh
      scan-policy.ts             // ScanPolicy type + DEFAULT_POLICY
  assets/model/
```

## CDK Project Layout

```
infra/
  bin/app.ts                     // Storage → Cognito → Analytics → Policy
  lib/
    storage-stack.ts
    cognito-stack.ts             // IAM resource uses year=*/month=*/day=* wildcard
    analytics-stack.ts
    policy-stack.ts              // DynamoDB + Lambda + API Gateway + seed policies
  lib/constructs/
    initial-user.ts
    athena-view.ts
```

## Data Models

### Finding record schema (Parquet)

| Field | Parquet type | Notes |
|---|---|---|
| `finding_id` | `STRING` | UUIDv4 |
| `user_id` | `STRING` | Cognito Identity Pool identity ID (`us-east-1:<uuid>`) |
| `scan_timestamp` | `STRING` | ISO 8601 UTC |
| `source_url` | `STRING` | Full URL of scanned tab |
| `page_title` | `STRING` | `document.title` |
| `pii_category` | `STRING` | One of the 8 categories |
| `matched_text` | `STRING` | Unmasked span text |
| `confidence_score` | `DOUBLE` | Model score in `[0, 1]` |
| `operating_point` | `STRING` | `high_precision` / `balanced` / `high_recall` |
| `extension_version` | `STRING` | SemVer from `manifest.json` |

> **Important:** `user_id` is the Cognito **Identity Pool identity ID** (format `us-east-1:<uuid>`), NOT the User Pool `sub`. This matches the IAM policy variable `${cognito-identity.amazonaws.com:sub}` which resolves to the identity ID at runtime. The `AwsCreds` interface exposes `identityId` from `GetId` so the SW can patch findings before Parquet serialization.

### S3 partition layout

```
s3://<bucket>/findings/
  year=YYYY/
    month=MM/
      day=DD/
        user_id=<identity-pool-id>/
          <scan_timestamp_epoch_ms>_<uuid4>.parquet
```

The IAM policy on the authenticated role allows:
```
arn:aws:s3:::bucket/findings/year=*/month=*/day=*/user_id=${cognito-identity.amazonaws.com:sub}/*
```

### Org scan policy schema (DynamoDB `pii-scan-policies`)

Partition key: `urlPattern` (String)

| Field | Type | Description |
|---|---|---|
| `urlPattern` | String (PK) | URL pattern, e.g. `web.whatsapp.com` |
| `trigger` | String | `manual` \| `navigation` \| `form_submit` \| `accumulate` |
| `enabled` | Boolean | Org-level on/off switch |
| `accumulateWindowMinutes` | Number | Minutes of inactivity before flush |
| `accumulateMaxChars` | Number | Flush buffer at this character count |
| `categories` | List\<String\> | Override PII categories for this URL |
| `operatingPoint` | String | Override operating point for this URL |
| `description` | String | Human-readable policy note |

Pre-seeded policies:

| URL pattern | Trigger | Window |
|---|---|---|
| `web.whatsapp.com` | accumulate | 5 min / 10k chars |
| `app.slack.com` | accumulate | 5 min / 10k chars |
| `*.salesforce.com` | navigation | — |
| `mail.google.com` | navigation | — |

### Settings schema (chrome.storage.sync)

```ts
interface Settings {
  categories: Record<PiiCategory, boolean>;
  operatingPoint: 'high_precision' | 'balanced' | 'high_recall';
  redaction: {
    enabled: boolean;
    maskingCharacter: '*' | '?';
    alsoRedactInputFields: boolean;
  };
  triggers: {
    icon_click: true;
    enter_key: boolean;
    context_menu: boolean;
    keyboard_shortcut: boolean;
    form_submit: boolean;
  };
  upload: {
    autoUpload: boolean;       // serialize + upload after each scan; default true
    backgroundScan: boolean;   // use org policy for auto-triggers; default false
  };
}
```

## Key Subsystems and Algorithms

### Model inference via offscreen document

The `openai/privacy-filter` model (1.5B params, sparse MoE with 128 experts) requires WebGPU — the WASM backend cannot handle its memory requirements. MV3 service workers do not have `navigator.gpu`, so inference runs in an offscreen document:

1. SW creates the offscreen document on first scan (`chrome.offscreen.createDocument`)
2. CS sends `offscreen/classify` message to SW
3. SW forwards to offscreen doc
4. Offscreen doc runs `pipeline('token-classification', 'openai/privacy-filter', { device: 'webgpu', dtype: 'q4' })`
5. Returns spans to SW → CS

ONNX runtime WASM files are bundled locally (`ort-wasm-simd-threaded.asyncify.wasm`) and referenced via `ort.env.wasm.wasmPaths = { wasm: chrome.runtime.getURL('assets/...') }`. Setting `wasmPaths` as an object (not a string) ensures the bundled inline JS loader is used instead of a CDN dynamic import, which the extension CSP blocks.

### user_id patching

The content script has no access to auth tokens, so it leaves `user_id = ''`. The service worker patches it before Parquet serialization:

```
creds = await authClient.getAwsCreds()
// creds.identityId = 'us-east-1:<uuid>'  ← Identity Pool identity ID
patchedFindings = findings.map(f => ({ ...f, user_id: creds.identityId }))
```

If `user_id` is empty (not signed in), the upload is skipped and the batch is enqueued for later retry.

### Upload deduplication

A 3-second per-tab dedup window prevents multiple `scan/result` messages from the same tab (e.g., trigger coalescing edge cases) from producing duplicate S3 uploads. The popup still shows all results; only the first upload per window is sent.

### S3 uploader error handling

- **401** → clear tokens (credentials revoked), prompt re-auth
- **403** → do NOT clear tokens (IAM permission denial, not credential failure); enqueue for retry
- **5xx / network** → retry with exponential backoff `2s, 4s, 8s` ± 25% jitter, max 3 retries

### Org scan policy triggers

| Trigger | When it fires | Best for |
|---|---|---|
| `manual` | Only on explicit user action | Default for all sites |
| `navigation` | `chrome.tabs.onUpdated` status=complete | CRM, email, HR (data already rendered) |
| `form_submit` | Form submit / Enter key | Traditional forms |
| `accumulate` | Buffer typed text; flush after inactivity | Chat apps (WhatsApp, Slack) |

The accumulate trigger buffers Enter-key text per tab. When the buffer exceeds `accumulateMaxChars` or `accumulateWindowMinutes` of inactivity passes, a full-page scan is triggered. This prevents scanning on every message in a chat app.

Both `navigation` and `accumulate` triggers are gated by `settings.upload.backgroundScan === true` (user opt-in, default off).

### PKCE auth flow

```
Extension SW → chrome.identity.launchWebAuthFlow → Cognito Hosted UI
Cognito → redirect https://<extid>.chromiumapp.org/?code=...
SW → POST /oauth2/token (code + code_verifier) → id_token, refresh_token
SW → AES-GCM encrypt tokens → storage.local
SW → GetId(identityPoolId, id_token) → identityId
SW → GetCredentialsForIdentity(identityId, id_token) → temp AWS creds
```

Token storage key derivation: HKDF-SHA256 over `chrome.runtime.id` + per-install random salt.

### Parquet serialization

Uses `hyparquet-writer` with **static imports** (not dynamic `import()`). MV3 service workers forbid dynamic `import()` per the HTML spec — the original lazy-load approach crashed with "import() is disallowed on ServiceWorkerGlobalScope".

### DOM shims in the service worker

The AWS SDK's XML deserializer references `DOMParser` and `Node.ELEMENT_NODE` which don't exist in service workers. Minimal shims are installed at SW module load time:

- `globalThis.DOMParser` — hand-rolled XML parser sufficient for S3 error envelopes
- `globalThis.Node` — constants `ELEMENT_NODE=1`, `TEXT_NODE=3`, etc.
- `globalThis.window` — aliased to `self` for Vite's modulepreload polyfill
- `globalThis.document` — stub with no-op DOM methods

### Offline queue

- Bounded at 50 entries in `chrome.storage.local` keyed by `queue:<epoch>_<uuid>`
- Items with empty `user_id` in their S3 key are purged at drain time (stale items from before sign-in)
- On sign-in, `drainQueue()` is called to flush any queued items

## Correctness Properties

### Property 1: DOM text extraction equals visible text
*For any* DOM tree, the extractor's output SHALL equal the concatenation of visible text nodes in document order, and `offsets` SHALL partition `[0, text.length)`.
**Validates: Requirements 1.1**

### Property 2: Findings filter respects enabled categories
*For any* Settings and input text, emitted Findings SHALL contain no finding whose `pii_category` is disabled.
**Validates: Requirements 1.2, 2.3, 13.4, 14.9**

### Property 3: Chunking partitions text and bounds tokens
*For any* input text `T` and limit `L`, chunks SHALL concatenate to `T`, offsets SHALL partition `[0, T.length)`, and each chunk SHALL have estimated tokens ≤ `L`.
**Validates: Requirements 1.5**

### Property 4: Settings persist through storage round-trip
*For any* valid Settings, write → read SHALL return a deep-equal value.
**Validates: Requirements 2.2, 2.6, 3.2**

### Property 5: Operating_Point maps to documented Viterbi bias
*For any* Operating_Point, `biasFor(op)` SHALL return the documented value.
**Validates: Requirements 3.3, 14.9**

### Property 6: Parquet serialization round-trip
*For any* Finding list, `deserialize(serialize(findings))` SHALL equal the input across all 10 columns.
**Validates: Requirements 4.1, 4.2**

### Property 7: S3 partition path derives from scan_timestamp and user_id
*For any* Finding, the S3 key SHALL have `year`/`month`/`day` matching UTC components of `scan_timestamp` and `user_id` matching the finding's `user_id`.
**Validates: Requirements 4.3**

### Property 8: File names are unique under concurrency
*For any* N concurrent `newFileName()` calls, the resulting set SHALL have cardinality N.
**Validates: Requirements 4.4**

### Property 9: Token encryption round-trip
*For any* token string `s` and key `k`, `decrypt(encrypt(s, k), k)` SHALL equal `s`.
**Validates: Requirements 5.2**

### Property 10: Token staleness predicate
`isStale(now, expiresAt)` SHALL return `true` iff `now >= expiresAt - 300_000`.
**Validates: Requirements 5.3**

### Property 11: Every upload uses SSE-KMS
Every `PutObjectCommand` SHALL include `ServerSideEncryption = 'aws:kms'` and non-empty `SSEKMSKeyId`.
**Validates: Requirements 6.2**

### Property 12: Retry converges with bounded attempts
At most 4 total attempts; cumulative sleep ≈ `2s + 4s + 8s` within jitter tolerance.
**Validates: Requirements 6.4, 6.5**

### Property 13: Offline queue invariant
Queue length SHALL remain ≤ 50 at all times; exactly one warning per full-queue burst.
**Validates: Requirements 6.6**

### Property 14: Length-preserving redaction
`mask(s, maskingChar).length === s.length` and every char equals `maskingChar`.
**Validates: Requirements 13.3**

### Property 15: Editable_Fields are not redacted without opt-in
With `alsoRedactInputFields=false`, no input/textarea/contenteditable value SHALL be modified.
**Validates: Requirements 13.5**

### Property 16: Redact + Undo is identity on visible text
`visibleText(D) === visibleText(undo(redact(D)))`.
**Validates: Requirements 13.6**

### Property 17: Redaction emits no network traffic
Zero fetch/XHR/sendBeacon/WebSocket calls during redaction.
**Validates: Requirements 13.7**

### Property 18: matched_text captures pre-redaction span
`matched_text` SHALL equal the original DOM span text before masking.
**Validates: Requirements 13.8**

### Property 19: Scan_Trigger coalescing
Emitted scan count SHALL equal the number of maximal clusters with gaps > 500ms.
**Validates: Requirements 14.10**

## Error Handling

| Failure mode | Response |
|---|---|
| WebGPU unavailable | Fall back to WASM; show one-time notification. |
| Chunk inference throws | Skip chunk, mark scan partial, continue. |
| Parquet dynamic import in SW | Prevented by static imports (was a runtime crash). |
| S3 upload 401 | Clear tokens, prompt re-auth. |
| S3 upload 403 | Do NOT clear tokens; enqueue for retry (IAM permission issue, not credential failure). |
| S3 upload 5xx / network | Retry with backoff; enqueue after 3 failures. |
| DOMParser not defined in SW | Shimmed at module load time. |
| Node not defined in SW | Shimmed at module load time. |
| Empty user_id in S3 key | Skip upload, enqueue; purge stale empty-user_id items at drain time. |
| Offline queue full (50 items) | Pause new scans, notify user. |
| Policy API unreachable | Fall back to DEFAULT_POLICY (manual only). |
| Cognito refresh 400/401 | Clear tokens, prompt re-sign-in. |

## Testing Strategy

| Layer | Tool | What it covers |
|---|---|---|
| Property-based tests | `fast-check` (Vitest) | Correctness Properties 1–19; min 100 iterations each. |
| Unit tests | Vitest | Pure-function edge cases, UI defaults, error paths. |
| Integration tests | Vitest + mock `chrome.*` | Auth flow, scan happy path, redaction+undo, form-submit coalescing. |
| CDK snapshot tests | `@aws-cdk/assertions` | Resource shape for all 4 stacks. |
| CDK security posture | `cdk-nag` (AwsSolutions pack) | IAM, S3, Cognito, KMS rules. |
| Athena view validation | Integration test (live AWS) | All 10 views return expected rows on seed data. |
| End-to-end | Playwright | Happy-path scan → Parquet in LocalStack S3. |

## Open Questions and Design Decisions

1. **Pure-JS Parquet library** — `hyparquet` (pure-ES, no WASM fetch, works in MV3 SW). Static imports required; dynamic `import()` is forbidden in service workers.

2. **Glue crawler vs. Partition Projection** — Partition Projection is the default. A disabled-by-default Glue crawler is kept in CDK for operators who need it.

3. **user_id = Identity Pool identity ID** — The IAM policy variable `${cognito-identity.amazonaws.com:sub}` resolves to the Identity Pool identity ID at runtime, not the User Pool sub. The extension uses `creds.identityId` (from `GetId`) to patch findings before upload.

4. **403 does not clear tokens** — S3 returns 403 for both credential failures AND IAM permission denials. Clearing tokens on 403 caused a race condition where freshly-saved tokens were deleted when a stale queued item (with empty user_id) was uploaded. Only 401 clears tokens.

5. **Offscreen document for WebGPU** — The `openai/privacy-filter` model requires WebGPU. Service workers don't have `navigator.gpu`. Offscreen documents do. The ONNX runtime WASM files are bundled locally to avoid CDN fetches blocked by the extension CSP.

6. **Background scanning opt-in** — `settings.upload.backgroundScan` defaults to `false`. Users must explicitly enable it in Options. This prevents unexpected scans on org-policy-matched pages without user awareness.
