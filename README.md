# PII Detection Chrome Extension

A Manifest V3 Chrome extension that detects Personally Identifiable
Information (PII) on any web page using an on-device transformer model,
optionally redacts it in the DOM, and uploads structured findings to
Amazon S3 for centralized analysis via Amazon Athena. The cloud side is
a minimal AWS CDK app covering Cognito auth, KMS-encrypted S3 storage,
Glue/Athena analytics, and a DynamoDB-backed org policy API.

> **tl;dr** — The model runs in your browser via WebGPU. Page text
> never leaves the device. Only the structured findings (category,
> confidence score, URL, timestamp) are uploaded, encrypted with a
> customer-managed KMS key, and queryable by auditors via 10 pre-built
> Athena views.

---

## Table of contents

- [Purpose](#purpose)
- [How it works](#how-it-works)
- [Repository layout](#repository-layout)
- [Prerequisites](#prerequisites)
- [Quick start](#quick-start)
  - [1. Deploy AWS infrastructure](#1-deploy-aws-infrastructure)
  - [2. Configure the extension](#2-configure-the-extension)
  - [3. Build and load](#3-build-and-load)
  - [4. Register the OAuth callback URL](#4-register-the-oauth-callback-url)
  - [5. First scan](#5-first-scan)
- [Configuration](#configuration)
- [Using the extension](#using-the-extension)
  - [Scan triggers](#scan-triggers)
  - [Redaction](#redaction)
  - [Operating point](#operating-point)
  - [Upload controls](#upload-controls)
- [Enterprise background scanning](#enterprise-background-scanning)
- [Analytics](#analytics)
- [Security model](#security-model)
- [Development](#development)
- [Troubleshooting](#troubleshooting)
- [Further reading](#further-reading)

---

## Purpose

Most DLP tooling either (a) scans data at rest in a data lake after the
fact, or (b) proxies all browser traffic through a centralized gateway.
Both approaches miss the interactive surface — the text a user types
into forms, pastes into chats, or reads on a dashboard — and the second
is a privacy problem in itself (the proxy sees everything).

This project takes a different shape:

1. **Inference runs locally** in the browser via WebGPU. The
   `openai/privacy-filter` token-classification model classifies each
   token in the page's visible text. Page text and model weights never
   leave the device.
2. **Only findings travel.** When PII is detected, the extension
   serializes a compact Parquet file with 10 structured columns
   (category, confidence, URL, timestamp, matched text, etc.) and
   uploads it to an SSE-KMS S3 bucket scoped per-user by IAM.
3. **Org admins get dials, not dashboards-only.** A DynamoDB-backed
   policy API lets admins configure per-URL scan behavior (scan on
   page load for CRM, buffer typed text on chat apps, etc.) without
   touching the extension.
4. **Auditors query a normal data lake.** Ten pre-built Athena views
   cover the common SecOps and executive reporting questions. Raw
   findings are queryable with standard SQL; no custom tooling
   required.

The result: a privacy-preserving DLP signal that works on every site
the user visits, with an audit trail that stays under the
organization's control.

---

## How it works

```
┌──────────────────────────── Browser ────────────────────────────┐
│                                                                  │
│  Content Script   ──►  Service Worker  ──►  Offscreen Document   │
│  - DOM extract         - orchestration        - WebGPU inference │
│  - redaction           - auth (PKCE)          - privacy-filter   │
│  - scan triggers       - S3 upload                               │
│                        - policy polling                          │
│                        - offline queue                           │
│                                                                  │
│  Popup / Options ─────►  settings + telemetry UI                 │
└──────────────────────────────────────────────────────────────────┘
                                │
                                │  (HTTPS, SSE-KMS)
                                ▼
┌────────────────────────────── AWS ───────────────────────────────┐
│                                                                  │
│  Cognito  ◄──►  Identity Pool  ──►  STS  ──►  authenticated role │
│    ▲                                              │              │
│    │ (ID token)                                   ▼              │
│  PolicyAPI ──►  Lambda ──►  DynamoDB              S3 (SSE-KMS)   │
│  (HTTPS, Cognito authorizer)   │                   ▲             │
│                                ▼                   │             │
│                        pii-scan-policies        Glue + Athena    │
│                                                 (10 views)       │
└──────────────────────────────────────────────────────────────────┘
```

Key design choices (full rationale in
[`.kiro/specs/pii-detection-chrome-extension/design.md`](.kiro/specs/pii-detection-chrome-extension/design.md)):

- **Offscreen document for inference.** The `openai/privacy-filter`
  model requires WebGPU. MV3 service workers have no `navigator.gpu`;
  offscreen documents do. The SW lazily creates the offscreen doc on
  first scan and reuses it.
- **Date-only S3 partitions.** Objects land under
  `findings/year=YYYY/month=MM/day=DD/<epoch>_<uuid>.parquet`. `user_id`
  is a column inside each Parquet file, not a partition key — keeps the
  IAM policy simple and partition projection straightforward.
- **Static imports in the service worker.** MV3 service workers forbid
  dynamic `import()`. The Parquet writer (`hyparquet-writer`) and AWS
  SDK are statically imported.
- **SW DOM shims.** The AWS SDK's XML deserializer references
  `DOMParser`, `Node`, `window`, `document`. The SW installs minimal
  shims at module load so S3 error envelopes parse cleanly.
- **401 clears tokens, 403 does not.** 401 means credentials are
  revoked; 403 means IAM denied the call with perfectly valid tokens.
  Clearing tokens on 403 would force re-auth for every IAM
  misconfiguration.
- **3-second per-tab upload dedup.** The popup still shows every scan
  result, but only the first upload per tab per 3s window is sent to
  S3.

---

## Repository layout

```
.
├── README.md                         ← you are here
├── extension/                        Chrome Extension (TypeScript + Vite)
│   ├── .env.example                  build-time config template
│   ├── manifest.json                 MV3 manifest (CSP templated at build)
│   ├── vite.config.ts                loads .env, templates manifest
│   └── src/
│       ├── background/               service worker, policy client, accumulate buffer
│       ├── content/                  content script, DOM extractor, redaction, triggers
│       ├── offscreen/                WebGPU inference via Transformers.js
│       ├── popup/                    toolbar popup + upload telemetry
│       ├── options/                  Settings_Panel
│       ├── upload/                   Parquet writer, S3 uploader, offline queue
│       ├── auth/                     PKCE client, encrypted token store
│       └── shared/                   types, settings, messages, config
├── infra/                            AWS CDK app (TypeScript)
│   ├── INFRA.md                      ← operational reference
│   ├── bin/app.ts                    stack wiring + cdk-nag
│   └── lib/
│       ├── storage-stack.ts          S3 + KMS CMK
│       ├── cognito-stack.ts          User Pool + Identity Pool + auth role
│       ├── analytics-stack.ts        Glue + Athena + 10 views
│       └── policy-stack.ts           DynamoDB + Lambda + API Gateway
└── .kiro/
    ├── specs/pii-detection-chrome-extension/   requirements, design, tasks
    └── steering/                               engineering rules
```

**For cloud-side details** — exactly what each stack provisions, the
DynamoDB policy schema, the seeded policy rows, how to add/edit/delete
policies, and the operational runbook — see **[`infra/INFRA.md`](infra/INFRA.md)**.

---

## Prerequisites

- **Node.js** 20+ and **npm** 10+
- **AWS CLI** configured (`aws configure`) in `us-east-1` (or change
  `VITE_AWS_REGION` after deploy)
- **AWS CDK v2** bootstrap run once per account/region
  (`npx cdk bootstrap`)
- **Chrome 120+** with WebGPU enabled (default in recent Chrome)
- **~500 MB free disk** for the cached model weights (one-time)

---

## Quick start

### 1. Deploy AWS infrastructure

```bash
cd infra
npm install
npx cdk bootstrap                                        # once per account/region

# Supply the initial admin email AND a temporary password at deploy
# time. Neither value is stored in source. The password must satisfy
# the user-pool policy (10+ chars, upper, lower, digit, symbol) and
# the user is forced to change it on first sign-in.
#
# The password is passed to CloudFormation as a NoEcho parameter so it
# never appears in `describe-stacks`, CDK diff output, or CloudTrail.
INITIAL_USER_EMAIL=you@example.com \
INITIAL_USER_PASSWORD='ChooseAStrongOne@1!' \
  npm run deploy                                         # ~10 min first time
```

Four stacks deploy in order: `PiiStorage` → `PiiCognito` → `PiiAnalytics`
→ `PiiPolicy`. Each emits CloudFormation outputs you'll need in the next
step. See **[`infra/INFRA.md`](infra/INFRA.md)** for what each stack
contains and how to operate them.

An initial Cognito admin user is created:

- **Username:** `michshap`
- **Temporary password:** the value you supplied in
  `INITIAL_USER_PASSWORD` above (change it on first sign-in)

> Prefer not to type the password into the shell? Invoke `cdk deploy`
> directly and it will prompt for the `InitialUserTemporaryPassword`
> parameter interactively:
>
> ```bash
> npx cdk deploy PiiCognito \
>   --parameters InitialUserEmail=you@example.com
> # CDK prompts: Enter InitialUserTemporaryPassword:
> ```

### 2. Configure the extension

Copy the env template and fill it in with the CDK outputs:

```bash
cd ../extension
cp .env.example .env
```

Edit `extension/.env`:

```bash
# Cognito (from PiiCognito outputs)
VITE_COGNITO_DOMAIN=pii-detection-<account>.auth.us-east-1.amazoncognito.com
VITE_COGNITO_CLIENT_ID=<UserPoolClientId>
VITE_COGNITO_IDENTITY_POOL_ID=<IdentityPoolId>
VITE_COGNITO_USER_POOL_ID=<UserPoolId>
VITE_AWS_REGION=us-east-1

# Storage (from PiiStorage outputs)
VITE_S3_BUCKET=<FindingsBucketName>
VITE_KMS_KEY_ARN=<FindingsKeyArn>

# Policy API (from PiiPolicy output; leave empty to disable org policies)
VITE_POLICY_API_URL=<PolicyApiUrl>
```

`.env` is git-ignored by default. `.env.example` is committed as the
template. The extension has no runtime environment access — Vite inlines
these values at build time and the resulting bundle contains literal
strings (see `extension/src/shared/config.ts`).

### 3. Build and load

```bash
npm install
npm run build            # writes dist/
```

Then:

1. Open `chrome://extensions`.
2. Toggle **Developer mode** on.
3. Click **Load unpacked** and select `extension/dist/`.
4. Pin the **PII Detection** icon to the toolbar.

To produce a distributable zip instead:

```bash
npm run package          # dist/ + extension-<version>.zip
```

### 4. Register the OAuth callback URL

Cognito needs to allow the PKCE redirect URL that Chrome derives from
the installed extension's ID.

1. Copy the extension ID from `chrome://extensions` after loading it.
2. The redirect URL is `https://<extension-id>.chromiumapp.org/`.
3. Register it via CDK (the callback URL is a persistent CloudFormation
   parameter on the stack, so the value survives subsequent deploys):

   ```bash
   cd ../infra
   npx cdk deploy PiiCognito \
     --parameters InitialUserEmail=you@example.com \
     --parameters InitialUserTemporaryPassword="$INITIAL_USER_PASSWORD" \
     --parameters CallbackUrl=https://<extension-id>.chromiumapp.org/
   ```

   `InitialUserTemporaryPassword` is a NoEcho parameter; CDK requires
   you to either pass it explicitly on every stack update or answer
   the interactive prompt. Once the parameter is set for a given
   deploy, future `cdk deploy PiiCognito` runs keep the same
   `CallbackUrl` unless you pass a new one.

   Alternatively via the Cognito console: User pools → your pool → App
   integration → App client → edit Hosted UI → add the URL to **Allowed
   callback URLs**. (Console edits are safe as long as you also pass
   `CallbackUrl=` on the next CDK deploy so the parameter stays in sync.)

> The extension ID changes if you reload the unpacked extension from a
> different directory, or if you publish to the Chrome Web Store.
> Re-deploy `PiiCognito` with the new `CallbackUrl` when that happens.

### 5. First scan

1. Click the extension icon → **Sign in** → authenticate with `michshap`
   / the temporary password you set via `INITIAL_USER_PASSWORD` → set a
   permanent password when prompted.
2. Navigate to any page with test PII (names, emails, phone numbers).
3. Click **Scan this tab**.
4. The first scan downloads the model from HuggingFace (~500 MB,
   one-time). Subsequent scans use the browser's cached copy.
5. Findings appear in the popup grouped by category.
6. Upload telemetry (Uploaded / Queued / Failed) updates live; click
   **View findings in S3 ↗** to see them in the console.

---

## Configuration

All deployment-specific identifiers live in **`extension/.env`**:

| Variable | Source | Required |
|---|---|---|
| `VITE_COGNITO_DOMAIN` | `PiiCognito` output `CognitoDomain` | yes |
| `VITE_COGNITO_CLIENT_ID` | `PiiCognito` output `UserPoolClientId` | yes |
| `VITE_COGNITO_IDENTITY_POOL_ID` | `PiiCognito` output `IdentityPoolId` | yes |
| `VITE_COGNITO_USER_POOL_ID` | `PiiCognito` output `UserPoolId` | yes |
| `VITE_AWS_REGION` | your region | yes |
| `VITE_S3_BUCKET` | `PiiStorage` output `FindingsBucketName` | yes |
| `VITE_KMS_KEY_ARN` | `PiiStorage` output `FindingsKeyArn` | yes |
| `VITE_POLICY_API_URL` | `PiiPolicy` output `PolicyApiUrl` | no (empty disables policies) |

The Vite build resolves these once at `npm run build` time. No runtime
environment is required — the bundle ships as static files.

The manifest's CSP `connect-src` is also templated at build: it includes
your actual Cognito domain plus the specific S3 and Cognito API
hostnames for your region. See the `resolveManifest` helper in
`extension/vite.config.ts`.

---

## Using the extension

### Scan triggers

Configure which events start a scan in **Options** → Scan Triggers:

| Trigger | Default | Details |
|---|---|---|
| Toolbar icon click | on (non-configurable) | Click the extension icon |
| Context menu | on | Right-click → "Scan for PII" |
| Keyboard shortcut | on | `Cmd+Shift+P` / `Ctrl+Shift+P` (change in `chrome://extensions/shortcuts`) |
| Enter key in editable field | off | Press Enter in a text field |
| Form submit | off | Submit any `<form>` |

Mechanics:

- **500 ms coalescing** — events within 500 ms collapse into a single
  scan (prevents Enter + form-submit firing twice).
- **5 s per-tab cooldown** on auto-triggers (`enter_key`, `form_submit`)
  to stop fast typists from flooding the model.
- **Manual triggers** (icon, context menu, keyboard shortcut) bypass
  the cooldown — the user explicitly asked for the scan.

### Redaction

Options → Redaction:

- **Redact detected PII** (default: off) — replaces each character of a
  detected span with a mask character. Length-preserving, so the page
  layout doesn't reflow.
- **Mask character** — `*` or `?`.
- **Also redact input fields** (default: off) — opt-in required before
  the extension touches `<input>`, `<textarea>`, or `contenteditable`
  elements.

Redaction is a pure DOM mutation in the user's browser. No network
egress happens from the redaction path — the property-based test suite
verifies this at every release (Property 17 in the spec). The Undo
button in the popup restores the original text for the current tab
session.

The unmasked `matched_text` is always captured **before** mutation and
included in the uploaded finding so auditors can review what was
actually detected.

**SPA resilience.** Modern apps like WhatsApp Web, Slack, and Gmail
re-render aggressively — the DOM you masked a second ago may be
replaced with fresh markup the moment the user scrolls or a new
message arrives. Two mechanisms keep redaction sticky:

1. A **live-DOM string fallback**: when the extractor's stored offset
   no longer resolves to a live text node, the engine searches every
   visible text node for the original matched text and masks each
   occurrence in place.
2. A **MutationObserver re-apply loop**: once any span has been
   masked, a global `characterData` observer watches for the host app
   re-rendering the original text back in, and immediately re-applies
   the mask.

The extractor also walks **open Shadow DOM** roots and collects the
values of `<input>`, `<textarea>`, and `contenteditable` elements, so
the model classifies form-control content and the engine masks it.
All input-field masking stays gated by the "Also redact input fields"
opt-in.

### Operating point

Options → Operating Point — a precision/recall dial:

| Setting | Bias | Best for |
|---|---|---|
| `high_precision` | +2.0 | Low false-positive tolerance (compliance, audits) |
| `balanced` (default) | 0.0 | General-purpose |
| `high_recall` | -2.0 | Maximum coverage (investigations) |

The bias shifts the Viterbi decoder in the `openai/privacy-filter`
model. High recall catches more PII at the cost of more false
positives.

### Upload controls

Options → Upload:

- **Automatically upload findings** (default: on) — when off, findings
  stay entirely in the browser. The popup still shows counts; nothing
  is serialized or sent.
- **Enable background scanning** (default: off) — when off, only manual
  triggers run regardless of any org policy matching the URL. Required
  opt-in for `navigation` and `accumulate` policy triggers.

The popup shows live telemetry: **Uploaded** (this session), **Queued**
(offline queue depth), **Failed** (this session), and the timestamp of
the most recent upload/failure. The offline queue holds up to **50
items**; when full the extension pauses new scans and shows a
notification. Queued items retry automatically on the next successful
sign-in or network recovery.

### Test page

The popup and Options both expose an **Open test page** button. It
sends `GET` to a URL you configure in **Options → Test Page** with
`Authorization: <id-token>` attached, expects a JSON response shaped
`{ "url": "https://..." }`, and opens that URL in a new tab.

Intended usage: point it at the `/demo-link` endpoint deployed by the
`PiiPolicy` CDK stack. That endpoint mints a short-lived HMAC-signed
URL to a demo HTML page that exercises every scan trigger (toolbar
icon click, Enter key, context menu, keyboard shortcut, form submit,
and a chat-style accumulate flow) with synthetic PII pre-populated
across all 8 categories. See
[`infra/INFRA.md`](infra/INFRA.md#piipolicy--org-scan-policy-subsystem)
for the server side.

Any URL that returns `{ url: string }` works — the field is a generic
"open a signed URL" hook, not hard-wired to the CDK stack.

---

## Enterprise background scanning

When `VITE_POLICY_API_URL` is set and the user enables **background
scanning** in Options, the extension polls `GET /policy?url=<url>` for
each navigation and respects the org's configured behavior.

Four trigger types:

| Trigger | Behavior | Best for |
|---|---|---|
| `manual` | No auto-scan (default for unknown URLs) | Any site |
| `navigation` | Scan once per page load | CRM, email, HR dashboards |
| `form_submit` | Scan on form submit / Enter key | Traditional forms |
| `accumulate` | Buffer typed text; scan after inactivity | WhatsApp, Slack, Teams |

Four seed policies ship pre-configured (WhatsApp, Slack, Salesforce,
Gmail). Add your own with a DynamoDB PutItem:

```bash
aws dynamodb put-item --table-name pii-scan-policies --item '{
  "urlPattern":  {"S": "app.hubspot.com"},
  "trigger":     {"S": "navigation"},
  "enabled":     {"BOOL": true},
  "description": {"S": "HubSpot CRM: scan on page load"}
}'
```

The extension caches policy responses for **15 minutes** per URL.
Full field reference, seeding workflow, and CLI examples:
**[`infra/INFRA.md`](infra/INFRA.md#piipolicy--org-scan-policy-subsystem)**.

---

## Analytics

Open the Athena console → workgroup `pii-findings-workgroup` → database
`pii_findings_db`. Ten views are ready to query:

### Auditor / SecOps

| View | Purpose |
|---|---|
| `v_findings_by_category` | Counts grouped by category × source URL |
| `v_findings_by_user` | Counts and distinct URLs per user |
| `v_high_confidence_findings` | Rows with `confidence_score > 0.95` |
| `v_findings_timeline` | Daily counts per category |
| `v_secret_and_account_findings` | Secrets and account numbers, newest first |

### Executive

| View | Purpose |
|---|---|
| `v_exec_total_scans` | Totals — all time + last 30 days |
| `v_exec_pii_capture_rate` | Percent of findings per category |
| `v_exec_top_risky_domains` | Top 20 source domains |
| `v_exec_operating_point_distribution` | Scans per Operating_Point |
| `v_exec_adoption_trend` | Distinct active users per calendar week |

Example:

```sql
SELECT * FROM pii_findings_db.v_findings_by_category LIMIT 50;
```

Workgroup config: **1 GB per-query scan cap**, SSE-S3 encrypted results,
30-day expiration on query output. Partitions are projected
(year/month/day) so queries don't need `MSCK REPAIR`. `user_id` is a
column inside each Parquet file — it's the Cognito Identity Pool
identity ID (`us-east-1:<uuid>`), not the User Pool sub.

Full schema and view SQL: **[`infra/INFRA.md`](infra/INFRA.md#piianalytics--how-findings-are-queried)**.

---

## Security model

- **Local-first inference** — model weights and page text never leave
  the device. Only structured findings travel.
- **PKCE OAuth 2.0** — public client, no client secret. Auth tokens are
  stored AES-GCM-encrypted in `chrome.storage.local`, with the key
  derived via HKDF-SHA256 over the extension runtime ID + a per-install
  random salt. The key is non-extractable.
- **Token refresh** — ID tokens are refreshed transparently 5 minutes
  before expiry via the refresh token. Refresh responses that 400/401
  clear the token set and prompt re-auth.
- **Scoped IAM** — the authenticated role has `s3:PutObject` only on
  `findings/year=*/month=*/day=*/*` in the findings bucket, conditional
  on `s3:x-amz-server-side-encryption=aws:kms`. Nothing else. No
  List, no Get, no other buckets.
- **SSE-KMS enforced** — every `PutObject` carries
  `ServerSideEncryption=aws:kms` with the CMK ARN. The bucket policy
  denies PUTs that omit these headers; the extension never issues such
  PUTs.
- **No CDN fetches** — ONNX runtime WASM files are bundled locally.
  The manifest CSP `connect-src` is narrow: `self`, HuggingFace (model
  download only), the specific Cognito and S3 endpoints for your
  region.
- **No dynamic imports in the SW** — MV3 forbids them; static imports
  everywhere.
- **Redaction emits zero network traffic** — verified by property test
  Property 17.
- **401 clears tokens, 403 does not** — 403 means IAM denial with
  valid tokens; clearing them on 403 would force re-auth for every
  permission misconfig.

Property-based tests in `extension/src/**/*.test.ts` verify each of
these invariants over 100+ random inputs per property. 19 correctness
properties in total — see
[`.kiro/specs/pii-detection-chrome-extension/design.md`](.kiro/specs/pii-detection-chrome-extension/design.md)
for the full list.

---

## Development

```bash
# Extension
cd extension
npm install
npm run typecheck            # tsc --noEmit
npm test                     # vitest — 59 unit + property-based tests
npm run build                # vite build → dist/
npm run package              # build + zip → extension-<version>.zip
npm run e2e                  # Playwright (requires a built extension)

# Infrastructure
cd ../infra
npm install
npm test                     # vitest — snapshot + structural tests (no AWS)
npx cdk synth                # CloudFormation templates → cdk.out/
npm run deploy               # deploys all 4 stacks
                             # (needs INITIAL_USER_EMAIL + INITIAL_USER_PASSWORD)

# Integration tests against live AWS
cd infra
RUN_INTEGRATION=1 \
  E2E_FINDINGS_BUCKET=<your-bucket> \
  E2E_GLUE_DATABASE=pii_findings_db \
  E2E_ATHENA_WORKGROUP=pii-findings-workgroup \
  npm test
```

Property tests use `fast-check` with a minimum of 100 iterations per
property. Never reduce `numRuns` below 100 or mark properties
`.skip` — each property maps 1:1 to a requirement.

Test suite covers: settings round-trip (incl. the `demo` block),
Parquet round-trip, redaction length-preservation, redact+undo
identity, redaction zero-egress, input-field opt-in, token encryption,
offline-queue invariants, and scan-trigger coalescing (Properties
1–19 in `.kiro/specs/pii-detection-chrome-extension/design.md`).

Engineering rules for contributing: [`.kiro/steering/pii_steering.md`](.kiro/steering/pii_steering.md)
(MV3 constraints, IAM scope, error handling, redaction invariants,
CDK posture).

---

## Troubleshooting

**"Authorization page could not be loaded" on Sign in**
The extension's callback URL isn't registered in Cognito. Follow the
[Register the OAuth callback URL](#4-register-the-oauth-callback-url)
step.

**"Could not establish connection. Receiving end does not exist."**
The tab was opened before the extension loaded, so the content script
isn't running in it. The service worker auto-injects the content
script on demand via `chrome.scripting.executeScript` (the `scripting`
permission is declared in the manifest for exactly this case); if that
also fails, the page is likely restricted (`chrome://`, Chrome Web
Store, `view-source:`). Open a regular web page and try again.

**Scan ran but nothing got masked**
Check the page console (not the SW console) for `[PII]` lines. Common
causes:
- *Findings in input fields* — masking inputs requires the "Also
  redact input fields" opt-in. Enable it under Options → Redaction.
- *`form_submit` / `enter_key` didn't fire the scan* — both are **off
  by default**. Enable them under Options → Scan Triggers.
- *Spans have `start:0, end:0`* — happens on pages with heavy RTL or
  mixed-script text where the model returns zero offsets. The engine
  falls back to a live-DOM string search using `matched_text`, which
  covers this case as long as the needle is ≥ 2 characters.
- *Model reports 84 findings but popup shows 0* — the counts only
  update on `scan/result` broadcasts; if the SW console shows the
  upload succeeding but the popup never updates, reopen the popup
  (it's re-rendered on every open).

**Form-control values (name, email, phone) weren't classified**
The extractor walks the DOM tree and `<input>` / `<textarea>` values
aren't tree nodes, so a second pass explicitly collects them. If that
pass is missing, the model never sees the typed value. Make sure your
build is up to date (`npm run build` in `extension/`) — earlier
versions only collected visible text nodes.

**Uploaded=0, Queued growing**
The queue likely contains stale items enqueued before sign-in (empty
`user_id` in the S3 key). The drain loop purges these automatically on
sign-in. If it doesn't, clear them from the SW console:

```js
chrome.storage.local.get(null).then(all => {
  const q = Object.keys(all).filter(k => k.startsWith('queue:'));
  return chrome.storage.local.remove(q);
}).then(() => console.log('cleared'));
```

**Model download stalls**
The `openai/privacy-filter` weights are ~500 MB, downloaded once from
HuggingFace. If the download stalls, check `connect-src` in
`chrome://extensions` → the extension's CSP should include
`https://huggingface.co https://*.hf.co`. Cached weights live in
Chrome's HTTP cache (clearing browser cache forces a re-download). See
`extension/assets/model/README.md` for how to ship pre-bundled weights
if an offline-first install is required.

**"SW inactive" in chrome://extensions**
Normal. MV3 service workers go idle after ~30 s. Click the "service
worker" link in `chrome://extensions` to wake it. It auto-starts on any
extension event (message, tab update, etc.).

**AccessDenied on S3 PUT**
Usually means the user isn't signed in (SW couldn't patch `user_id`),
the tab just opened and creds haven't loaded yet (the upload is
enqueued — watch the Queued counter), or the IAM role doesn't match the
partition in the key. Check the SW console for
`[SW] patched findings with user_id=<identity-id>`.

**CDK deploy fails on `PiiAnalytics` — "Custom::AthenaView" timeout**
The `AwsCustomResource` backing each Athena view waits for
`StartQueryExecution` to succeed. A cold Athena workgroup's first query
can take 30+ s. Retry the deploy; the custom resource is idempotent
(`CREATE OR REPLACE VIEW`).

---

## Further reading

- **[`infra/INFRA.md`](infra/INFRA.md)** — complete AWS infrastructure
  reference: what each stack provisions, the DynamoDB policy schema,
  seeding workflow, CLI examples for managing policies, and an
  operational runbook.
- **[`extension/README.md`](extension/README.md)** — extension-scoped
  development notes.
- **[`.kiro/specs/pii-detection-chrome-extension/requirements.md`](.kiro/specs/pii-detection-chrome-extension/requirements.md)**
  — formal requirements in EARS notation.
- **[`.kiro/specs/pii-detection-chrome-extension/design.md`](.kiro/specs/pii-detection-chrome-extension/design.md)**
  — architectural rationale, data models, correctness properties.
- **[`.kiro/steering/pii_steering.md`](.kiro/steering/pii_steering.md)**
  — engineering rules that apply repo-wide.
