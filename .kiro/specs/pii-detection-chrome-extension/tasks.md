# Implementation Plan: PII Detection Chrome Extension

## Overview

Convert the feature design into a series of prompts for a code-generation LLM that will implement each step with incremental progress. Make sure that each prompt builds on the previous prompts, and ends with wiring things together. There should be no hanging or orphaned code that isn't integrated into a previous step. Focus ONLY on tasks that involve writing, modifying, or testing code.

Implementation language is **TypeScript** for both the Chrome Extension (Manifest V3) and the AWS CDK app. Property-based tests use **fast-check** with a minimum of 100 iterations; unit tests use **Vitest**; CDK uses **snapshot tests + cdk-nag**; E2E uses **Playwright** against LocalStack.

The plan has two top-level deliverables that can progress in parallel after scaffolding:

1. Chrome Extension (`extension/`)
2. CDK Infrastructure (`infra/`) — four stacks: Storage, Cognito, Analytics, Policy

## Architectural Notes from Design

- **Inference runs in an offscreen document**, not the content script or service worker. The `openai/privacy-filter` model requires WebGPU; MV3 service workers have no `navigator.gpu`.
- **`user_id` is the Cognito Identity Pool identity ID** (`us-east-1:<uuid>`), NOT the User Pool `sub`. The SW patches findings before Parquet serialization.
- **Parquet uses `hyparquet-writer` with static imports only.** MV3 service workers forbid dynamic `import()`.
- **SW needs DOM shims** (`DOMParser`, `Node`, `window`, `document`) installed at module load because the AWS SDK's XML deserializer references them.
- **403 does NOT clear tokens** (IAM permission vs credential failure). Only 401 clears tokens.
- **Org scan policy subsystem** adds a 4th CDK stack (DynamoDB + Lambda + API Gateway) and SW-side policy client with 15-min cache and `accumulate` trigger.

## Tasks

- [x] 1. Scaffold Chrome Extension project
  - Create `extension/` with `package.json`, `tsconfig.json`, Vite config with MV3 plugin, `vitest.config.ts`, `manifest.json` (MV3, permissions `activeTab`, `storage`, `identity`, `notifications`, `contextMenus`, `offscreen`, CSP restricting scripts to `'self'` and Cognito domain, no `eval`), and the directory layout from design (`src/background`, `src/content`, `src/offscreen`, `src/popup`, `src/options`, `src/upload`, `src/auth`, `src/shared`, `assets/model`)
  - Install runtime deps: `@huggingface/transformers`, `hyparquet`, `hyparquet-writer`, `@aws-sdk/client-s3`, `@aws-sdk/client-cognito-identity`
  - Install dev deps: `typescript`, `vite`, `@crxjs/vite-plugin`, `vitest`, `fast-check`, `@playwright/test`
  - _Requirements: 12.1, 12.2, 12.3_

- [ ] 2. Shared types, settings schema, and message contracts
  - [x] 2.1 Create `src/shared/finding.ts` with the `Finding` interface and `PiiCategory` union
    - Fields match the Parquet schema in design (finding_id, user_id, scan_timestamp, source_url, page_title, pii_category, matched_text, confidence_score, operating_point, extension_version)
    - Document that `user_id` holds the Cognito Identity Pool identity ID (`us-east-1:<uuid>`), not the User Pool sub
    - _Requirements: 4.2_
  - [ ] 2.2 Update `src/shared/settings.ts` with upload + background-scan fields
    - Add `upload: { autoUpload: boolean; backgroundScan: boolean }` with defaults `autoUpload: true`, `backgroundScan: false`
    - Keep existing defaults: all 8 categories enabled, operating_point `balanced`, redaction disabled, mask `*`, alsoRedactInputFields false, triggers {icon_click:true, enter_key:false, context_menu:true, keyboard_shortcut:true, form_submit:false}
    - _Requirements: 2.4, 3.4, 13.1, 13.2, 14.3_
  - [ ] 2.3 Extend `src/shared/messages.ts` with new typed unions
    - Add `AccumulateText` (CS → SW: per-keystroke text for accumulate-policy tabs)
    - Add `UploadStatus` (SW → popup: {uploaded, queued, failed} counters)
    - Add `StatusRefresh` (popup → SW: pull current status)
    - Add `OffscreenClassify` (SW ↔ offscreen: text-in / spans-out)
    - Keep existing ScanRequest, ScanResult, UndoRequest, AuthStatus, QueueStatus
    - _Requirements: 1.1, 1.4_
  - [ ] 2.4 Create `src/shared/scan-policy.ts` with `ScanPolicy` type and `DEFAULT_POLICY`
    - Fields: `urlPattern`, `trigger` (`manual`|`navigation`|`form_submit`|`accumulate`), `enabled`, `accumulateWindowMinutes`, `accumulateMaxChars`, `categories?`, `operatingPoint?`, `description?`
    - `DEFAULT_POLICY` = `{ trigger: 'manual', enabled: true }` for unknown URLs
    - _Requirements: new (policy subsystem from design)_

- [x] 3. Settings storage layer with sync → local fallback
  - [x] 3.1 Implement `src/shared/settings-store.ts` with `loadSettings()`, `saveSettings()`, `onChange()`, using `chrome.storage.sync` and falling back to `chrome.storage.local` on `chrome.runtime.lastError`; emits a user-visible notification on fallback
    - _Requirements: 2.2, 2.5, 2.6, 3.2, 13.1, 14.2_
  - [x] 3.2 Property test for settings round-trip
    - **Property 4: Settings persist through storage round-trip**
    - **Validates: Requirements 2.2, 2.6, 3.2**
    - fast-check generator produces arbitrary valid `Settings` (including new `upload` block); run min 100 iterations using an in-memory `chrome.storage` mock

- [x] 4. DOM text extractor
  - [x] 4.1 Implement `src/content/dom/text-extractor.ts` using `TreeWalker` with `NodeFilter.SHOW_TEXT`, skipping `script`/`style`/`noscript`/`[hidden]`/`[aria-hidden="true"]` and invisible nodes; recurses into same-origin iframes; returns `{ text, offsets }` and maintains a `Map<number, Node>` keyed by `nodeId`
    - _Requirements: 1.1_
  - [x] 4.2 Property test for DOM extraction ↔ visible text
    - **Property 1: DOM text extraction equals visible text**
    - **Validates: Requirements 1.1**
    - fast-check generator builds synthetic JSDOM trees with a mix of visible/hidden nodes; assert concatenation equality and offsets-partition invariant; min 100 iterations

- [x] 5. Chunker for >128k tokens
  - [x] 5.1 Implement `src/content/model/chunker.ts` with `chunkBySentences(text, maxTokens=128_000)` using `Intl.Segmenter` (with regex fallback), 4-char/token estimator, and global-offset preservation
    - _Requirements: 1.5_
  - [x] 5.2 Property test for chunking invariants
    - **Property 3: Chunking partitions text and bounds tokens**
    - **Validates: Requirements 1.5**
    - fast-check generator emits arbitrary unicode strings; assert concatenation equals input, offsets partition `[0, T.length)`, and per-chunk token estimate ≤ 128_000; min 100 iterations

- [x] 6. Operating_Point → Viterbi bias lookup
  - [x] 6.1 Implement `src/content/model/operating-points.ts` exporting the lookup table `{ high_precision: +2.0, balanced: 0.0, high_recall: -2.0 }` and a pure `biasFor(op)` function
    - _Requirements: 3.3, 14.9_
  - [x] 6.2 Property test for Operating_Point mapping
    - **Property 5: Operating_Point maps to documented Viterbi bias**
    - **Validates: Requirements 3.3, 14.9**
    - fast-check `constantFrom` over the three labels; assert `biasFor` returns the documented value; min 100 iterations

- [ ] 7. Transformers.js Privacy_Filter wrapper (relocated to offscreen document)
  - [ ] 7.1 Move the Privacy_Filter wrapper into `src/offscreen/offscreen.ts` (NOT the content script)
    - Offscreen document owns the `pipeline('token-classification', 'openai/privacy-filter', { device: 'webgpu', dtype: 'q4' })` call
    - Listens for `OffscreenClassify` messages from the SW, returns spans
    - Applies Operating_Point bias on each call
    - Surfaces download progress via callback → SW → popup
    - _Requirements: 1.2, 1.3, 1.6, 1.7, 12.4_
  - [ ] 7.2 Create `src/offscreen/offscreen.html` shell and wire SW to create it lazily
    - SW calls `chrome.offscreen.createDocument` on first scan with reason `DOM_SCRAPING` or `BLOBS` and justification string
    - SW reuses the offscreen doc across scans; closes on idle (optional)
    - _Requirements: 1.2, 1.7_
  - [ ] 7.3 Bundle ONNX runtime WASM files locally and configure `ort.env.wasm.wasmPaths`
    - Set `ort.env.wasm.wasmPaths = { wasm: chrome.runtime.getURL('assets/ort-wasm-simd-threaded.asyncify.wasm'), ... }` as an OBJECT (not a string) to force the bundled inline JS loader and bypass CDN dynamic import (blocked by extension CSP)
    - Also set `env.allowLocalModels = true` + `env.localModelPath` for the privacy-filter weights under `assets/model/`
    - Emit one-time WASM-fallback notification when `navigator.gpu` is unavailable
    - _Requirements: 12.4, 12.5_
  - [ ] 7.4 Apply category filter to emitted spans before returning to SW
    - _Requirements: 1.2, 2.3, 14.9_
  - [ ]* 7.5 Property test for category filter
    - **Property 2: Findings filter respects enabled categories**
    - **Validates: Requirements 1.2, 2.3, 13.4, 14.9**
    - fast-check generators for settings + synthetic finding arrays; assert no emitted finding has a disabled `pii_category`; min 100 iterations

- [x] 8. Redaction engine
  - [x] 8.1 Implement `src/content/dom/redaction-engine.ts` with length-preserving masking via text-node splitting, an in-memory session undo stack, single- and multi-node span handling, and `console.warn` on missing-node fallback
    - _Requirements: 13.3, 13.4, 13.6, 13.9_
  - [x] 8.2 Respect the "Also redact input fields" opt-in for `<input>`/`<textarea>`/`contenteditable`
    - _Requirements: 13.5_
  - [x] 8.3 Capture `matched_text` from the pre-redaction span before mutation, and guarantee no network egress from the redaction path (no `fetch`/`XHR`/`sendBeacon`/WebSocket calls)
    - _Requirements: 13.7, 13.8_
  - [x] 8.4 Property test for length-preserving mask
    - **Property 14: Length-preserving redaction**
    - **Validates: Requirements 13.3**
  - [x] 8.5 Property test for Editable_Field opt-in
    - **Property 15: Editable_Fields are not redacted without opt-in**
    - **Validates: Requirements 13.5**
  - [x] 8.6 Property test for redact + undo identity
    - **Property 16: Redact + Undo is identity on visible text**
    - **Validates: Requirements 13.6**
  - [x] 8.7 Property test for zero network traffic during redaction
    - **Property 17: Redaction emits no network traffic**
    - **Validates: Requirements 13.7**
  - [x] 8.8 Property test for matched_text pre-redaction capture
    - **Property 18: matched_text captures pre-redaction span**
    - **Validates: Requirements 13.8**

- [ ] 9. Scan_Trigger dispatcher with 500ms coalescing
  - [x] 9.1 Implement `src/content/triggers/scan-trigger.ts` registering listeners for icon_click (SW side), enter_key, context_menu, keyboard_shortcut (command id `scan_pii`, default `Ctrl+Shift+P`), and form_submit; each guarded by its settings toggle
    - _Requirements: 14.1, 14.2, 14.4, 14.5, 14.6, 14.8_
  - [x] 9.2 Implement a pure 500ms coalescer that groups incoming ScanRequest events into maximal clusters separated by gaps > 500ms
    - _Requirements: 14.10_
  - [ ] 9.3 Extend the trigger dispatcher to emit `AccumulateText` messages when the active tab's policy is `accumulate`
    - On Enter key in Editable_Fields, send the current value to the SW instead of triggering an immediate scan
    - _Requirements: new (accumulate trigger)_
  - [x] 9.4 Property test for Scan_Trigger coalescing
    - **Property 19: Scan_Trigger coalescing**
    - **Validates: Requirements 14.10**

- [ ] 10. Policy client and accumulate buffer (SW-side)
  - [ ] 10.1 Implement `src/background/policy-client.ts` with `getPolicy(url)` that calls `GET /policy?url=<url>` with the Cognito ID token and caches responses for 15 minutes per URL
    - On API unreachable or non-2xx, fall back to `DEFAULT_POLICY` (manual only)
    - _Requirements: new (policy API integration)_
  - [ ] 10.2 Implement `src/background/accumulate-buffer.ts` as a per-tab text buffer
    - `push(tabId, text)` appends; `flush(tabId)` returns and clears
    - Flush on `accumulateMaxChars` exceeded OR `accumulateWindowMinutes` of inactivity
    - On flush, the SW triggers a full-page scan for that tab
    - Both `navigation` and `accumulate` auto-triggers are gated by `settings.upload.backgroundScan === true`
    - _Requirements: new (accumulate trigger, background-scan opt-in)_
  - [ ]* 10.3 Unit tests for policy client cache + accumulate buffer flush
    - Mock `fetch` for policy responses; assert 15-min cache hit/miss
    - Simulate time passage; assert inactivity-based flush and size-based flush
    - _Requirements: new_

- [ ] 11. Checkpoint — extension core logic + offscreen inference
  - Ensure all tests pass, ask the user if questions arise.

- [ ] 12. Parquet writer (hyparquet-writer, static imports only)
  - [ ] 12.1 Implement `src/upload/parquet-writer.ts` with `writeFindings(findings)` and `readFindings(bytes)` using `hyparquet-writer` (write) + `hyparquet` (read), Snappy compression, single row group, schema matching design
    - Use **static imports only** at the top of the file — no dynamic `import()` (forbidden in MV3 service workers per HTML spec)
    - _Requirements: 4.1, 4.2_
  - [ ]* 12.2 Property test for Parquet round-trip
    - **Property 6: Parquet serialization round-trip**
    - **Validates: Requirements 4.1, 4.2**
    - fast-check generator emits `Finding[]` obeying schema constraints; assert `readFindings(writeFindings(f))` deep-equals `f` across all 10 columns; min 100 iterations

- [x] 13. S3 partition path builder
  - [x] 13.1 Implement `src/upload/partition-path.ts` exporting `buildKey(finding)` producing `findings/year=YYYY/month=MM/day=DD/user_id=<identityId>/<epochMs>_<uuid>.parquet` from the finding's `scan_timestamp` (UTC) and `user_id` (Identity Pool identity ID)
    - _Requirements: 4.3_
  - [x] 13.2 Property test for partition derivation
    - **Property 7: S3 partition path derives from scan_timestamp and user_id**
    - **Validates: Requirements 4.3**

- [x] 14. Unique file-name generator
  - [x] 14.1 Implement `src/upload/file-name.ts` exporting `newFileName(ts)` = `${ts}_${crypto.randomUUID()}.parquet`
    - _Requirements: 4.4_
  - [x] 14.2 Property test for file-name uniqueness under concurrency
    - **Property 8: File names are unique under concurrency**
    - **Validates: Requirements 4.4**

- [x] 15. Token store with AES-GCM encryption
  - [x] 15.1 Implement `src/auth/token-store.ts` using WebCrypto AES-GCM with a key derived via HKDF-SHA256 over `chrome.runtime.id` + a per-install random salt persisted once in `storage.local`
    - _Requirements: 5.2_
  - [x] 15.2 Property test for token encryption round-trip
    - **Property 9: Token encryption round-trip**
    - **Validates: Requirements 5.2**

- [x] 16. Token staleness predicate
  - [x] 16.1 Implement `src/auth/staleness.ts` exporting `isStale(now, expiresAt)` returning `now >= expiresAt - 300_000`
    - _Requirements: 5.3_
  - [x] 16.2 Property test for staleness predicate
    - **Property 10: Token staleness predicate**
    - **Validates: Requirements 5.3**

- [ ] 17. PKCE auth client with identityId surfacing
  - [x] 17.1 Implement `src/auth/pkce-client.ts` with `signIn()`, `refreshIfStale()`, `signOut()` using `chrome.identity.launchWebAuthFlow`, PKCE (`code_verifier` + S256 `code_challenge`), code exchange against `/oauth2/token`, and refresh-token revocation via `/oauth2/revoke`
    - _Requirements: 5.1, 5.3, 5.4, 5.6_
  - [ ] 17.2 Update `AwsCreds` to include `identityId` from `GetId` and surface it to the uploader
    - `getAwsCreds()` returns `{ accessKeyId, secretAccessKey, sessionToken, expiration, identityId }`
    - SW uses `creds.identityId` to patch `user_id` on findings before Parquet write
    - _Requirements: 5.2, 5.5 (corrected per design: user_id = Identity Pool identity ID)_

- [ ] 18. SW DOM shims for AWS SDK
  - [ ] 18.1 Create `src/background/sw-shims.ts` installing minimal globals at SW module load
    - `globalThis.DOMParser` — hand-rolled XML parser sufficient for S3 error envelopes
    - `globalThis.Node` — constants `ELEMENT_NODE=1`, `TEXT_NODE=3`, etc.
    - `globalThis.window` — aliased to `self` for Vite's modulepreload polyfill
    - `globalThis.document` — stub with no-op DOM methods
    - Import shims at the very top of `service-worker.ts` so they run before any AWS SDK code
    - _Requirements: implied by 6.1 (S3 uploads from SW)_
  - [ ]* 18.2 Unit test that shims satisfy `@aws-sdk/client-s3` error parsing
    - Feed a canned S3 403 XML error body through the SDK's XML parser; assert it surfaces `Code`/`Message` without throwing
    - _Requirements: implied by 6.1_

- [ ] 19. S3 uploader with SSE-KMS, 401-only token clear, retry/backoff
  - [ ] 19.1 Update `src/upload/s3-uploader.ts` behavior
    - `PutObjectCommand` with `ServerSideEncryption: 'aws:kms'` and `SSEKMSKeyId: <arn>`
    - **On 401 only**: clear tokens (credentials revoked), prompt re-auth
    - **On 403**: do NOT clear tokens (IAM permission denial vs credential failure); enqueue for retry
    - On 5xx/network/`RequestTimeout`/`ThrottlingException`: exponential backoff `2s, 4s, 8s` ± 25% jitter, max 3 retries
    - _Requirements: 6.1, 6.2, 6.3, 6.4, 6.5_
  - [ ]* 19.2 Property test: every upload uses SSE-KMS
    - **Property 11: Every upload uses SSE-KMS**
    - **Validates: Requirements 6.2**
  - [ ]* 19.3 Property test: bounded retries and cumulative backoff
    - **Property 12: Retry converges with bounded attempts**
    - **Validates: Requirements 6.4, 6.5**
  - [ ]* 19.4 Unit test: 403 does NOT clear tokens
    - Stub S3 client to return 403; assert token store is unchanged and the item is enqueued
    - _Requirements: 6.5_

- [ ] 20. Upload deduplication
  - [ ] 20.1 Implement a 3-second per-tab dedup window in the SW
    - Keep a `Map<tabId, lastUploadAt>`; skip S3 upload (but still show in popup) if same tab uploaded within 3000ms
    - _Requirements: implied by 14.10 (coalescing) + design (dedup window)_

- [ ] 21. Offline queue bounded to 50 with purge-on-drain
  - [x] 21.1 Implement `src/upload/offline-queue.ts` backed by `chrome.storage.local` keys `queue:<epoch>_<uuid>` with `enqueue`, `drain`, `size`, rejects enqueue when size ≥ 50, emits a single warning notification, pauses new scans until drain progresses
    - _Requirements: 6.6_
  - [ ] 21.2 Add purge-on-drain for stale empty-`user_id` items
    - At drain time, inspect each queued item's S3 key; if `user_id=` is empty or missing, delete the entry silently (it was enqueued before sign-in)
    - Call `drainQueue()` on sign-in to flush immediately once creds are available
    - _Requirements: 6.6 + design (empty user_id purge)_
  - [x] 21.3 Property test for queue invariant
    - **Property 13: Offline queue invariant**
    - **Validates: Requirements 6.6**

- [ ] 22. Popup UI with upload telemetry
  - [ ] 22.1 Update `src/popup/popup.html` + `popup.ts` to show:
    - Findings counts grouped by category
    - Upload telemetry: Uploaded / Queued / Failed counters (subscribes to `UploadStatus` messages from SW)
    - "View findings in S3" button (opens console deep link; only enabled when signed in)
    - Undo redaction button
    - Auth status + Sign In/Out
    - _Requirements: 1.4, 13.6, 6.3_

- [ ] 23. Options page (Settings_Panel) with upload + background-scan toggles
  - [ ] 23.1 Update `src/options/options.html` + `options.ts` to include the new upload block
    - Auto-upload toggle (default on) — serialize + upload after each scan
    - Background-scan toggle (default off) — gate org-policy-driven `navigation` / `accumulate` triggers
    - Keep the existing 8 category toggles, Operating_Point selector with plain-language descriptions (default `balanced`), Redaction toggle + mask `*`/`?` selector + alsoRedactInputFields toggle, Scan_Trigger toggles (icon_click always-on/disabled control, enter_key, context_menu, keyboard_shortcut, form_submit) with their documented defaults, instructions linking to `chrome://extensions/shortcuts`, Sign In/Sign Out buttons
    - _Requirements: 2.1, 2.4, 2.6, 3.1, 3.4, 3.5, 13.1, 13.2, 14.2, 14.3, 14.7, 5.6 + design (upload settings)_

- [ ] 24. Service worker orchestration (offscreen, policy, accumulate, dedup, user_id patch)
  - [ ] 24.1 Rewrite `src/background/service-worker.ts` wiring together:
    - Shim imports at the top (`sw-shims.ts`)
    - Offscreen document lifecycle: lazy-create on first scan, reuse across scans, proxy classify messages
    - Scan dispatch on messages from triggers → policy lookup → offscreen classify → SW patches `user_id` from `creds.identityId` → Parquet (static import) → partition path → uploader with 3s dedup → offline queue fallback
    - Auth status broadcasts; on sign-in call `drainQueue()`
    - Policy client integration: `getPolicy(tabUrl)` per scan; accumulate buffer flush triggers a full-page scan
    - Notifications for queue full / WASM fallback / upload failures
    - Context-menu registration; command handler for `scan_pii`; drain-on-startup
    - `UploadStatus` broadcasts to popup after each upload outcome
    - _Requirements: 1.1, 1.3, 1.4, 4.5, 6.3, 6.5, 6.6, 12.5, 14.1, 14.5, 14.6 + design (offscreen, policy, accumulate, dedup, identityId patch)_

- [ ] 25. Content script orchestration (slimmed; inference moved to offscreen)
  - [ ] 25.1 Rewrite `src/content/content-script.ts` to run:
    - Extractor → chunker → send chunks to SW (SW forwards to offscreen for classify) → receive spans
    - Apply optional redaction using returned spans
    - Post ScanResult to SW with unmasked `matched_text` and empty `user_id` (SW will patch)
    - For accumulate-policy tabs, send `AccumulateText` to SW instead of triggering a scan on Enter
    - _Requirements: 1.1, 1.2, 1.5, 2.3, 13.3, 13.4, 13.8, 14.9 + design (offscreen routing, accumulate)_

- [ ] 26. Checkpoint — extension fully wired with offscreen + policy
  - Ensure all tests pass, ask the user if questions arise.

- [ ] 27. Extension integration tests (Vitest + jsdom + fake chrome.*)
  - [ ]* 27.1 Auth happy path: launchWebAuthFlow mock returns code, token exchange succeeds, tokens encrypted in storage.local, identity pool creds surfaced with `identityId`
    - _Requirements: 5.1, 5.2, 5.5_
  - [ ]* 27.2 Scan happy path: trigger → extract → chunk → SW → offscreen mock → spans → SW patches `user_id` with `identityId` → Parquet → partition path → S3 put mock called with SSE-KMS
    - _Requirements: 1.1, 4.1, 4.3, 6.1, 6.2_
  - [ ]* 27.3 Redaction + Undo: DOM mutates to masked text, popup Undo restores original visible text
    - _Requirements: 13.3, 13.6_
  - [ ]* 27.4 Form-submit trigger fires scan before submission completes; coalesces with Enter within 500ms; 3s per-tab upload dedup holds
    - _Requirements: 14.8, 14.10 + design (dedup)_
  - [ ]* 27.5 Accumulate policy flow: CS sends `AccumulateText` on Enter; buffer flushes on size or inactivity; full-page scan dispatched; gated by `backgroundScan=true`
    - _Requirements: new (accumulate trigger)_
  - [ ]* 27.6 403 response keeps tokens; 401 clears tokens
    - _Requirements: 6.5 + design (401-only clear)_

- [ ] 28. Playwright E2E against LocalStack S3
  - [ ]* 28.1 Add `playwright.config.ts` launching Chromium with the unpacked `dist/` extension and a LocalStack S3 endpoint; write one happy-path spec that scans a seeded fixture page and asserts a Parquet object appears at the expected partition key with `user_id=` equal to the Identity Pool identity ID
    - _Requirements: 1.1, 4.1, 4.3, 6.1, 6.2_

- [x] 29. Scaffold CDK infrastructure project
  - [x] 29.1 Run `cdk init app --language typescript` into `infra/`; add `cdk-nag`, `@aws-cdk/assertions`, Vitest; create `bin/app.ts`, `lib/storage-stack.ts`, `lib/cognito-stack.ts`, `lib/analytics-stack.ts`, `lib/policy-stack.ts`, `lib/constructs/initial-user.ts`, `lib/constructs/athena-view.ts`; configure `cdk.json` with `@aws-cdk/core:stackRelativeExports`
    - _Requirements: 7.1, 8.1, 9.1 + design (policy stack)_

- [x] 30. Storage stack (KMS + S3)
  - [x] 30.1 Implement `lib/storage-stack.ts` creating a customer-managed KMS CMK (alias `alias/pii-findings`), the findings bucket (versioning, SSE-KMS with the CMK, block all public access, lifecycle rule → Intelligent-Tiering at 30 days), a separate access-log bucket, and a bucket policy denying any `s3:PutObject` without `x-amz-server-side-encryption`
    - _Requirements: 8.1, 8.2, 8.3, 8.4, 8.5_
  - [x] 30.2 Snapshot test for storage stack synth
    - _Requirements: 8.1, 8.2, 8.3, 8.4_

- [ ] 31. Cognito stack (identity-ID-scoped IAM, wildcard date partition)
  - [ ] 31.1 Update `lib/cognito-stack.ts` IAM resource to use wildcard date partitions
    - Authenticated IAM role `s3:PutObject` scoped to `arn:aws:s3:::<findings-bucket>/findings/year=*/month=*/day=*/user_id=${cognito-identity.amazonaws.com:sub}/*`
    - The policy variable `${cognito-identity.amazonaws.com:sub}` resolves to the Identity Pool identity ID at runtime (matches extension's `creds.identityId`)
    - User Pool (email sign-in, self-registration disabled), User Pool Client (Authorization Code + PKCE, scopes `openid email profile`), Identity Pool, CloudFormation outputs for `UserPoolId`, `UserPoolClientId`, `IdentityPoolId`, Cognito domain
    - _Requirements: 7.1, 7.2, 7.3, 7.5 (corrected per design: identity ID not sub)_
  - [x] 31.2 Implement `lib/constructs/initial-user.ts` as an `AwsCustomResource` that calls `AdminCreateUser` with username `michshap`, temporary password `Welcome@!`, and `MessageAction: SUPPRESS`; treat `UsernameExistsException` as success
    - _Requirements: 7.4_
  - [ ] 31.3 Update snapshot test for cognito stack synth (new IAM resource shape)
    - _Requirements: 7.1, 7.2, 7.3, 7.4, 7.5_

- [x] 32. Analytics stack (Glue + Athena, partition projection default)
  - [x] 32.1 Implement `lib/analytics-stack.ts` creating Glue database `pii_findings_db`, the `findings` external table with the Parquet schema from design and partition projection on `year` (integer 2024–2099), `month`, `day`, and `user_id` (injected), pointing to `s3://<findings-bucket>/findings/`; create Athena workgroup with encrypted results and 1 GB per-query scan cap; add a disabled-by-default Glue crawler as a fallback
    - Partition projection is the default; the crawler exists only as a fallback per design decision
    - _Requirements: 9.1, 9.2, 9.3, 9.4, 9.5_
  - [x] 32.2 Implement `lib/constructs/athena-view.ts` as an `AwsCustomResource` that runs `StartQueryExecution` on `CREATE OR REPLACE VIEW …` against the workgroup for each CREATE/UPDATE lifecycle event, waits for success, and surfaces the view name
    - _Requirements: 10.1, 11.1_
  - [x] 32.3 Instantiate the 5 auditor/SecOps views via `AthenaView` (`v_findings_by_category`, `v_findings_by_user`, `v_high_confidence_findings`, `v_findings_timeline`, `v_secret_and_account_findings`) using the exact SQL from design
    - _Requirements: 10.1, 10.2, 10.3, 10.4, 10.5_
  - [x] 32.4 Instantiate the 5 executive views via `AthenaView` (`v_exec_total_scans`, `v_exec_pii_capture_rate`, `v_exec_top_risky_domains`, `v_exec_operating_point_distribution`, `v_exec_adoption_trend`) using the exact SQL from design
    - _Requirements: 11.1, 11.2, 11.3, 11.4, 11.5_
  - [x] 32.5 Snapshot test for analytics stack synth
    - _Requirements: 9.1, 9.2, 9.3, 9.4, 10.x, 11.x_

- [ ] 33. Policy stack (DynamoDB + Lambda + API Gateway)
  - [ ] 33.1 Implement `lib/policy-stack.ts` creating:
    - DynamoDB table `pii-scan-policies` with partition key `urlPattern` (String), PAY_PER_REQUEST, point-in-time recovery enabled
    - Lambda function (Node.js) exposing `GET /policy?url=<url>` that resolves the best-matching `urlPattern` (exact first, then domain-glob) and returns a `ScanPolicy` JSON
    - API Gateway (REST or HTTP) with a Cognito User Pool authorizer tied to the existing User Pool Client
    - Lambda IAM scoped to `dynamodb:GetItem`/`Query` on the policies table only
    - _Requirements: new (policy API subsystem)_
  - [ ] 33.2 Seed pre-configured policies via `AwsCustomResource` (PutItem)
    - `web.whatsapp.com` → accumulate, 5 min / 10k chars
    - `app.slack.com` → accumulate, 5 min / 10k chars
    - `*.salesforce.com` → navigation
    - `mail.google.com` → navigation
    - _Requirements: new (seeded policies from design)_
  - [ ]* 33.3 Snapshot test for policy stack synth
    - _Requirements: new_
  - [ ]* 33.4 Integration test for the `GET /policy` Lambda (unit-level, local)
    - Mock DynamoDB; assert exact match, glob match, and default fallback
    - _Requirements: new_

- [ ] 34. CDK app wiring + cdk-nag across 4 stacks
  - [ ] 34.1 Update `bin/app.ts` to instantiate all four stacks in dependency order (Storage → Cognito → Analytics → Policy) and surface outputs for `UserPoolId`, `UserPoolClientId`, `IdentityPoolId`, Cognito domain, findings bucket name, KMS key ARN, Athena workgroup name, Glue DB name, and Policy API endpoint URL
    - _Requirements: 7.5, 8.5, 9.1 + design (policy stack)_
  - [ ] 34.2 Apply `AwsSolutionsChecks` via `cdk-nag` to the app; document and add justified `NagSuppressions` inline for any accepted exceptions (including the new Policy stack)
    - _Requirements: 7.x, 8.x, 9.x, policy-stack_

- [ ] 35. Athena view integration test
  - [ ]* 35.1 Integration test (Vitest + AWS SDK v3, gated behind env var) that seeds fixture Parquet files into the findings bucket at representative partitions (using identity-ID-shaped `user_id` values), executes each of the 10 views via `StartQueryExecution`, polls for completion, and asserts row count / column shape for each
    - _Requirements: 10.1–10.5, 11.1–11.5_

- [ ] 36. Final checkpoint — all tests pass
  - Ensure all tests pass, ask the user if questions arise.

- [ ] 37. Packaging and distribution
  - [ ] 37.1 Update the `npm run package` script to zip `extension/dist/` (including the offscreen HTML + bundled ONNX WASM files) into `extension-<version>.zip` loadable via `chrome://extensions` as unpacked or via `.crx`
    - _Requirements: 12.1, 12.2, 12.3, 12.4_
  - [x] 37.2 Add an `npm run synth` script in `infra/` that runs `cdk synth` and writes templates to `infra/cdk.out/`
    - _Requirements: 7.x, 8.x, 9.x_
  - [ ] 37.3 Update the top-level `README.md` covering: install unpacked extension, run CDK `deploy` for all four stacks, sign in as `michshap` with temporary password `Welcome@!`, open each Athena view, and configure org scan policies in DynamoDB
    - _Requirements: 12.1, 7.4 + design (policy stack)_

## Notes

- Tasks marked with `*` are optional sub-tasks (tests, snapshots, integration) that can be skipped for a faster MVP; the model MUST NOT implement them automatically.
- Each property test corresponds 1:1 to a numbered Correctness Property in `design.md` and cites the requirements it validates.
- Property tests use fast-check with `{ numRuns: 100 }` minimum.
- Checkpoints (tasks 11, 26, 36) are natural pause points for review.
- No task performs UAT, production deploys, or manual end-to-end runs — E2E coverage is via Playwright + LocalStack only.
- Tasks that were completed against the earlier architecture and remain correct under the new design are kept marked `[x]`. Tasks that need rework to match the updated design (offscreen inference, policy/accumulate, identityId patching, static-import Parquet, SW shims, 401-only token clear, upload telemetry) are reset to `[ ]`.
