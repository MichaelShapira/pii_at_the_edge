# Browser-Native PII Detection: Catching Sensitive Data Before It Leaves the Tab

**by Michael Shapira | Amazon Web Services**

---

As organizations adopt more SaaS tools, chat platforms, and AI assistants, a familiar data-protection question keeps coming back: *"How do I know what sensitive information my users are typing into the browser — without becoming the one who reads all of it?"* AWS provides a strong foundation for data protection. [Amazon Macie](https://aws.amazon.com/macie/) discovers sensitive data in [Amazon S3](https://aws.amazon.com/s3/), [Amazon Comprehend](https://docs.aws.amazon.com/comprehend/latest/dg/pii.html) exposes PII-detection APIs for text at rest, and [AWS Network Firewall](https://aws.amazon.com/network-firewall/) plus [AWS Verified Access](https://aws.amazon.com/verified-access/) cover the network edge. These services handle data that has already been stored, processed, or is flowing through a controlled boundary.

For teams that also need **visibility at the interactive surface — the text a user types into a chat, pastes into an LLM prompt, or reads on a dashboard** — a complementary local layer can further strengthen data protection without routing every keystroke through a proxy.

This post introduces the **PII Detection Chrome Extension**, an open-source, browser-native solution that runs inference entirely on the device, optionally redacts sensitive text in place, and uploads only structured findings to an AWS data lake for centralized analytics. No page content ever leaves the browser; only what auditors actually need does.

---

## The Challenge: Scanning Data That Never Reaches the Data Lake

Most data loss prevention (DLP) tooling operates in one of two places. Scanners like Macie and traditional DLP suites inspect data **at rest** after it has already been stored somewhere the organization controls. Network DLP gateways and secure web proxies inspect data **in flight** by sitting between the user and the internet.

Both of these are valuable, and neither covers the moment that matters most for modern work: the second a user types a customer's Social Security number into a chat window, pastes a production database password into a generative AI prompt, or views a payroll report inside a browser tab. By the time the request hits a proxy, the sensitive data is already in someone else's pipeline. By the time it reaches a data lake scanner, it has already been stored somewhere — possibly somewhere you don't own.

There is also the inverse problem. Routing every byte of browser traffic through a centralized inspection point is itself a privacy concern. The proxy sees not just the sensitive data you wanted to flag, but every page, every message, every prompt. For many organizations, that is a control they don't actually want to have.

Consider a security team that wants to measure how often employees paste customer personally identifiable information (PII) into third-party chat tools. A data lake scan will not see it — the content is transient and lives only in the other vendor's browser tab. A proxy deployment will see it, but will also see everything else the employees do. Neither approach gives the team what it actually wants: a signal about PII events, with zero visibility into the underlying content unless a finding is generated.

This is the gap the PII Detection Chrome Extension is designed to fill.

---

## Introducing the PII Detection Chrome Extension

The [PII Detection Chrome Extension](https://github.com/example-org/pii-detection-chrome-extension) is an open-source, [Manifest V3](https://developer.chrome.com/docs/extensions/develop/migrate/what-is-mv3) Chrome extension paired with a minimal [AWS Cloud Development Kit (AWS CDK)](https://aws.amazon.com/cdk/) application. The extension runs a token-classification model directly inside the browser via [WebGPU](https://developer.chrome.com/docs/web-platform/webgpu), classifies the visible text on any page, optionally redacts detected spans in place, and uploads a compact structured record (category, confidence, URL, timestamp) to Amazon S3. The CDK app provisions the cloud side in four small stacks: storage, authentication, analytics, and an organization policy API.

The core insight behind the solution is straightforward: rather than proxying browser traffic to inspect it, the extension performs inference locally and sends only findings. The [`openai/privacy-filter`](https://huggingface.co/openai/privacy-filter) model and all page text stay on the device. What leaves is a structured record roughly the size of a log line, encrypted in transit and at rest with a customer-managed [AWS KMS](https://aws.amazon.com/kms/) key.

The solution supports two primary deployment patterns. In a **developer / knowledge-worker** scenario, individual users install the extension and gain local awareness of PII on the pages they visit, with optional redaction to keep sensitive text out of screen shares, recordings, and accidental copies. In an **enterprise governance** scenario, administrators deploy the CDK infrastructure, seed per-URL scan policies in [Amazon DynamoDB](https://aws.amazon.com/dynamodb/), and use [Amazon Athena](https://aws.amazon.com/athena/) to query the resulting data lake for SecOps and executive reporting. In both cases the extension behaves the same way at the edge: local inference, minimal egress, structured findings.

---

## How It Works: Architecture Deep Dive

The architecture is local-first on the browser side and event-driven on the cloud side, composed entirely of managed AWS services. The following diagram shows the complete data flow:

```
┌──────────────────────────── Browser ────────────────────────────┐
│                                                                  │
│   Content Script   ──►  Service Worker  ──►  Offscreen Document  │
│   - DOM extract         - orchestration        - WebGPU inference│
│   - redaction           - auth (PKCE)          - privacy-filter  │
│   - scan triggers       - S3 upload              model           │
│                         - policy polling                         │
│                         - offline queue                          │
│                                                                  │
│   Popup / Options  ─────►  settings + upload telemetry UI        │
└──────────────────────────────────────────────────────────────────┘
                                 │
                                 │  (HTTPS, SSE-KMS)
                                 ▼
┌────────────────────────────── AWS ───────────────────────────────┐
│                                                                  │
│  Amazon Cognito  ◄──►  Identity Pool  ──►  STS  ──►  auth role   │
│    ▲                                                   │         │
│    │ (ID token)                                        ▼         │
│  Policy API ──►  AWS Lambda ──►  Amazon DynamoDB    Amazon S3    │
│  (Amazon API Gateway,            pii-scan-policies  (SSE-KMS)    │
│   Cognito authorizer)                                  ▲         │
│                                                        │         │
│                                               AWS Glue + Amazon  │
│                                               Athena (10 views)  │
└──────────────────────────────────────────────────────────────────┘
```

**Local inference.** The extension's service worker lazily creates a Chrome [offscreen document](https://developer.chrome.com/docs/extensions/reference/api/offscreen) the first time a scan is requested. The offscreen document loads the `openai/privacy-filter` model via [Transformers.js](https://huggingface.co/docs/transformers.js) and runs token classification on WebGPU. This placement is deliberate: Manifest V3 service workers do not expose `navigator.gpu`, so WebGPU-backed inference cannot live in the service worker itself. Content scripts run in the page's world and would compete for resources with the host site. The offscreen document gives the extension a stable, private execution context with WebGPU access, and it is reused across scans for the life of the session.

**DOM extraction and redaction.** The content script walks the live DOM, including open [Shadow DOM](https://developer.mozilla.org/en-US/docs/Web/API/Web_components/Using_shadow_DOM) roots, and collects both text-node content and the values of `<input>`, `<textarea>`, and `contenteditable` elements. Detected spans can optionally be masked in place with a length-preserving character replacement so the page layout does not reflow. A [MutationObserver](https://developer.mozilla.org/en-US/docs/Web/API/MutationObserver) re-applies masks when single-page applications like Gmail, Slack, or WhatsApp Web re-render their DOM. Masking inside form controls is an explicit opt-in, and the unmasked text is always captured **before** mutation so the uploaded finding preserves the original detection evidence.

**Scan triggers.** Scans can start from the toolbar icon, a keyboard shortcut, a context menu, an Enter key in a text field, or a form submission. Events within a 500 ms window collapse into a single scan, and automatic triggers are subject to a 5-second per-tab cool-down to prevent fast typists from flooding the model. Manual triggers bypass the cool-down because the user has explicitly asked for the scan.

**Authentication.** Users sign in through [Amazon Cognito](https://aws.amazon.com/cognito/) with OAuth 2.0 Authorization Code + [PKCE](https://datatracker.ietf.org/doc/html/rfc7636). Tokens are stored AES-GCM-encrypted in `chrome.storage.local`, with the encryption key derived via HKDF-SHA256 over the extension runtime ID and a per-install random salt. The key is non-extractable. Credentials for AWS calls come from a Cognito Identity Pool, which issues short-lived credentials scoped to a single IAM role.

**Upload.** Findings are serialized as [Apache Parquet](https://parquet.apache.org/) files with a 10-column schema (finding ID, user ID, scan timestamp, source URL, page title, category, matched text, confidence, operating point, extension version). The service worker uploads each file to Amazon S3 with server-side encryption using a customer-managed KMS key. The bucket policy denies any upload that omits the SSE-KMS header, so misconfigured clients fail closed rather than silently writing unencrypted data.

**Analytics.** The CDK app provisions an [AWS Glue](https://aws.amazon.com/glue/) external table with [partition projection](https://docs.aws.amazon.com/athena/latest/ug/partition-projection.html) (year / month / day) over the S3 prefix, so no crawler is required at query time. Ten pre-built Athena views cover the most common SecOps and executive questions — findings by category, top risky domains, weekly adoption trend, high-confidence findings, and so on. The Athena workgroup enforces a 1 GiB per-query scan cap to prevent runaway costs.

**Organization policy.** An optional Cognito-authorized API, backed by [AWS Lambda](https://aws.amazon.com/lambda/) and DynamoDB, lets administrators configure per-URL scan behavior centrally. The extension polls this API on navigation and caches responses for 15 minutes per URL. This is how a security team can say "scan Salesforce on page load, buffer typed text on WhatsApp Web, leave everything else alone" without pushing an extension update.

---

## Local-First Inference: A Privacy-Preserving Default

One of the most important design decisions in the extension is that inference runs on the user's device. This has both privacy and operational consequences that are worth spelling out.

On the privacy side, the content of every scanned page — the chat messages, prompts, dashboard values, form inputs — never leaves the browser. The model weights are downloaded once from [Hugging Face](https://huggingface.co/) and cached by the browser's HTTP cache for every subsequent scan. The only data that travels to AWS is the structured finding record, which contains the category label, the confidence score, the URL, the timestamp, and the matched span. Administrators who want to reduce egress even further can disable automatic uploads entirely, in which case the extension surfaces counts in the popup and stores nothing cloud-side.

On the operational side, local inference eliminates an entire class of scaling and cost concerns. There is no inference endpoint to provision, no model host to patch, no GPU fleet to right-size, and no per-request charge for scanning. The only marginal cost of a scan is a few milliseconds of WebGPU compute on the user's machine. For organizations with thousands of users each performing hundreds of scans a day, this is qualitatively different from running a centralized inference service.

The trade-off, of course, is that each user needs a browser capable of running the model. Chrome 120+ with WebGPU enabled (the default in recent versions) meets the requirement, and the model weights land at roughly 500 MB, downloaded once. For constrained environments, the same model runs on the [ONNX Runtime WebAssembly backend](https://onnxruntime.ai/docs/execution-providers/Web-Assembly-EP.html) as a fallback, trading latency for broader device support. WASM runtime files are bundled with the extension rather than fetched from a CDN, so the extension works inside a restrictive [Content Security Policy](https://developer.chrome.com/docs/extensions/reference/manifest/content-security-policy) without ever reaching out to third-party infrastructure at scan time.

---

## Graduated User Control: Operating Points and Scan Policies

A second important design decision is that the extension exposes a **precision / recall dial** rather than a binary on/off switch. The token-classification model is accurate, but every classifier operates on a trade-off curve: tighter precision means fewer false positives but more missed detections, and higher recall means the opposite.

Rather than picking a single point on that curve for every user, the extension lets the operator choose:

| Operating point | Bias | Best for |
|---|---|---|
| `high_precision` | +2.0 | Low false-positive tolerance (compliance, audits) |
| `balanced` (default) | 0.0 | General-purpose scanning |
| `high_recall` | -2.0 | Maximum coverage (investigations, incident response) |

The bias is applied to the model's [Viterbi decoder](https://en.wikipedia.org/wiki/Viterbi_algorithm) so the choice shifts where the decision boundary sits without retraining or swapping models. A compliance team running an audit can turn the dial to high precision and trust that what it sees is almost certainly real PII. An incident responder investigating a specific event can turn it to high recall to maximize the chance of catching anything relevant.

The second control plane — organization scan policies — lets administrators pick different triggers for different URLs. A traditional CRM like Salesforce makes sense to scan on page load, because the sensitive data is already rendered when the page is done loading. A chat application like Slack or WhatsApp Web does not: the interesting data arrives one keystroke at a time. For those, the `accumulate` trigger buffers typed text per tab and flushes a scan after a configurable window of inactivity or a character-count threshold, so the model sees a complete conversation rather than two-word fragments. A traditional web form uses `form_submit`. A page the admin has no opinion about stays on the default, which is `manual` — the user explicitly asks for a scan.

All of this configuration lives in a DynamoDB table named `pii-scan-policies` and is served to the extension over a Cognito-authorized API. Platform teams can add, edit, or disable policies with a single [AWS CLI](https://aws.amazon.com/cli/) command, with no extension redeployment required.

---

## Key Capabilities for Enterprise Deployments

Beyond the core local-inference loop, the extension includes several capabilities designed for production enterprise environments.

**Length-preserving, reversible redaction** keeps the page layout stable when sensitive text is masked. Masking a credit card number does not change the number of characters displayed, so the UI does not reflow and the user retains a natural sense of what was there. A session undo stack in memory lets the user restore the original text on the current tab without round-tripping through the server. Masking also works against the SPA re-render patterns used by modern chat and mail apps: a MutationObserver re-applies masks when the host app redraws the DOM, and a live-DOM string-search fallback handles cases where the original offsets no longer resolve to live text nodes.

**Date-only S3 partitions with `user_id` as a column** keep the IAM policy simple and the analytics story straightforward. The authenticated role is scoped to `arn:aws:s3:::<bucket>/findings/year=*/month=*/day=*/*` with an explicit condition that SSE-KMS is used. The `user_id` column inside each Parquet file is the Cognito Identity Pool identity ID, which matches the IAM policy variable `${cognito-identity.amazonaws.com:sub}` at runtime. This means every uploaded finding is attributable to a specific identity and every object in the bucket is encrypted under a customer-managed key, enforced both by IAM and by the bucket policy.

**An offline queue with bounded capacity** handles the case where a user scans a page while offline, while signed out, or during a transient AWS outage. Queued items are persisted in `chrome.storage.local`, capped at 50 entries to avoid unbounded growth, and retried with exponential backoff on the next successful sign-in or network recovery. Stale queued items whose identity context was incomplete at enqueue time are purged on the next drain so they do not pollute the data lake with anonymous uploads.

**Ten pre-built Athena views** cover the most common reporting questions without requiring any custom SQL. Auditor-facing views surface high-confidence findings, secret-and-account findings, and daily timelines. Executive-facing views cover total scans, PII capture rate by category, top risky domains, operating-point distribution, and weekly adoption trend. Both sets are created via an [AWS Custom Resource](https://docs.aws.amazon.com/cdk/api/v2/docs/aws-cdk-lib.custom_resources.AwsCustomResource.html) in the analytics stack, so every deployment gets the same views with the same names.

**A property-test suite with 19 named correctness properties** verifies the invariants that matter — redaction is length-preserving, redact + undo is identity on visible text, the redaction path emits zero network traffic, tokens are encrypted at rest, the offline queue is bounded, S3 uploads always carry SSE-KMS, and the Parquet writer round-trips all ten columns deep-equal. Every property runs at least 100 randomized iterations on every test run using [fast-check](https://github.com/dubzzz/fast-check), so regressions surface quickly.

---

## Getting Started

The solution deploys using AWS CDK and requires Node.js 20+, npm 10+, and the [AWS CDK CLI v2](https://docs.aws.amazon.com/cdk/v2/guide/cli.html). Deployment is straightforward:

```bash
# 1. Clone the repository
git clone https://github.com/example-org/pii-detection-chrome-extension.git
cd pii-detection-chrome-extension

# 2. Bootstrap CDK in your target account (one-time setup)
cd infra
npm install
npx cdk bootstrap

# 3. Deploy the four stacks (Storage → Cognito → Analytics → Policy)
INITIAL_USER_EMAIL=you@example.com npm run deploy

# 4. Configure the extension with the CDK outputs
cd ../extension
cp .env.example .env
# Fill in the Cognito, S3, KMS, and Policy API values from the CDK outputs

# 5. Build the extension and load it in Chrome
npm install
npm run build
# Open chrome://extensions, enable Developer mode, click "Load unpacked",
# and select extension/dist/
```

After deployment the system is immediately operational. An initial Cognito administrator user is seeded during the deploy, four default scan policies cover common chat and CRM applications, and the extension picks up all deployment-specific identifiers at build time from `.env`.

Adding new organization policies is a single AWS CLI call:

```bash
# Scan Workday on page load
aws dynamodb put-item --table-name pii-scan-policies --item '{
  "urlPattern":  {"S": "*.workday.com"},
  "trigger":     {"S": "navigation"},
  "enabled":     {"BOOL": true},
  "description": {"S": "Workday HR dashboard: scan on page load"}
}'
```

The extension caches policy responses for 15 minutes, so changes propagate to users within that window without an extension update.

Because the cloud side is fully serverless and the inference side is local, the solution incurs no baseline infrastructure cost. You pay for S3 storage for the findings you actually upload, for KMS calls made during upload, for the DynamoDB reads issued by the policy API, and for Athena queries when someone actually runs one. There are no inference endpoints to keep warm, no containers to patch, and no GPU fleet to scale.

---

## Security and Compliance Considerations

The extension is designed with security as a first-class concern.

All IAM roles follow the **principle of least privilege**. The Cognito Identity Pool's authenticated role grants exactly one action on one resource pattern: `s3:PutObject` on the date-partitioned findings prefix, conditioned on SSE-KMS being used under the specific customer-managed CMK. It does not grant `s3:ListBucket`, `s3:GetObject`, or access to any other bucket. A second narrow grant on `kms:GenerateDataKey` for the findings CMK lets the SDK encrypt each PUT. The policy Lambda is similarly scoped to `dynamodb:GetItem` and `dynamodb:Query` on the `pii-scan-policies` table only.

All data is **encrypted at rest and in transit**. The findings bucket is versioned, SSE-KMS-encrypted under a customer-managed CMK (`alias/pii-findings`), blocks all public access, and denies any `PutObject` that is not SSE-KMS under that CMK. A separate access-log bucket captures S3 access events. All AWS API calls use TLS, and all OAuth flows use PKCE. Authentication tokens are encrypted with AES-GCM in `chrome.storage.local` using a non-extractable key derived via HKDF-SHA256.

The solution also **refuses to load code from third-party infrastructure at scan time**. The extension's Content Security Policy allows connections only to the specific Cognito, S3, and [Hugging Face](https://huggingface.co/) hosts it actually needs. ONNX Runtime WebAssembly files are bundled with the extension rather than fetched from a CDN. The Manifest V3 service worker uses only static `import` statements; dynamic `import()` is forbidden by the V3 security model and is not used anywhere in the code.

**Redaction emits zero network traffic.** The redaction path contains no `fetch`, `XMLHttpRequest`, `sendBeacon`, or WebSocket calls, and this invariant is verified on every test run by a property test that intercepts all four APIs and asserts that none of them are called during redaction. Users who enable redaction but disable upload get a fully local-only experience — detection runs on their device, masking happens in their DOM, and nothing crosses a network boundary.

For organizations with stricter requirements, the CDK app is a good starting point for further hardening. The removal policy on the findings bucket, CMK, and DynamoDB table can be flipped from `DESTROY` to `RETAIN` before production deployment. The authenticated role's IAM policy can be narrowed further (for example to a specific IP range) via additional conditions. The Athena workgroup's 1 GiB per-query scan cap prevents accidental runaway queries, and can be lowered for environments that need tighter controls.

---

## Complementing AWS-Native Data Protection

It is worth being explicit about how this extension relates to AWS-native data protection services: it **complements** them rather than replacing them. Amazon Macie remains the right tool for classifying sensitive data already stored in S3, where it can scan large datasets on a schedule and maintain an authoritative inventory. Amazon Comprehend's PII detection APIs remain the right tool for back-end services that need to redact or analyze text server-side. AWS Network Firewall, AWS Verified Access, and AWS Web Application Firewall remain the right controls at the network and application edges.

The PII Detection Chrome Extension operates in a different layer: the **browser endpoint layer**. It answers a different question. Not *"what sensitive data is stored in my S3 buckets?"* and not *"is this request flowing through my proxy malicious?"*, but *"what is this user currently seeing, typing, or pasting — and can I flag it without being able to read the rest of their screen?"* The local-inference design means the extension can answer that question without ever becoming a new surveillance point.

The two approaches work together:

| Capability | Amazon Macie / Comprehend / Network controls | PII Detection Chrome Extension |
|---|---|---|
| Data-at-rest scanning in S3 | Authoritative source (Macie) | Not in scope |
| Server-side PII detection APIs | Authoritative source (Comprehend) | Not in scope |
| Network / edge inspection | Authoritative source (Network Firewall, Verified Access) | Not in scope |
| Visibility into pages the user views | Not in scope | Core capability |
| Visibility into text the user types | Not in scope | Core capability |
| In-place redaction in the browser DOM | Not in scope | Core capability |
| Centralized inspection of page content | Possible via proxy (with privacy cost) | Intentionally not in scope |
| Per-URL scan policy | Not in scope | Core capability |
| Structured findings in a data lake | Macie → S3 events | Extension → S3 / Athena |

---

## Conclusion

As SaaS adoption, collaborative chat, and generative AI assistants move more sensitive data into the browser, the ability to observe PII events at the point of interaction — without routing every keystroke through a proxy — is becoming a meaningful operational capability. AWS-native data protection services cover data at rest, server-side text processing, and network boundaries. For teams that additionally need visibility and optional redaction inside the browser itself, a browser-native layer addresses that specific requirement.

The PII Detection Chrome Extension provides that layer through a local-first architecture that runs a token-classification model on the user's device via WebGPU, optionally redacts detected spans in place, and uploads only structured findings to a KMS-encrypted S3 data lake for analytics through ten pre-built Athena views. Because inference runs on-device, there is no inference endpoint to scale; because only findings travel, users' page content stays private by default. An optional DynamoDB-backed policy API gives platform teams a central dial for per-URL scan behavior without shipping a new extension build.

Whether you are a security team measuring sensitive-data exposure in SaaS tools, an IT team building a privacy-preserving DLP signal, or an individual developer who wants to keep PII out of screen shares and LLM prompts, the PII Detection Chrome Extension provides the browser-native layer that complements your existing AWS data-protection setup.

The solution is available as open source. We invite the community to explore it, deploy it, and contribute to its continued development.

**To get started**, visit the [PII Detection Chrome Extension GitHub repository](https://github.com/example-org/pii-detection-chrome-extension) and follow the deployment guide in [`README.md`](../README.md) and [`infra/INFRA.md`](../infra/INFRA.md).

---

## About the Author

**Michael Shapira** is a solutions architect at Amazon Web Services based in Tel Aviv, Israel, specializing in generative AI and cloud-native architectures.

---

## Further Reading

- [Amazon Macie documentation](https://docs.aws.amazon.com/macie/latest/user/what-is-macie.html)
- [Amazon Comprehend PII detection](https://docs.aws.amazon.com/comprehend/latest/dg/pii.html)
- [Amazon Cognito Identity Pools](https://docs.aws.amazon.com/cognito/latest/developerguide/identity-pools.html)
- [Amazon Athena partition projection](https://docs.aws.amazon.com/athena/latest/ug/partition-projection.html)
- [Chrome Extensions — Manifest V3 migration](https://developer.chrome.com/docs/extensions/develop/migrate/what-is-mv3)
- [Chrome Offscreen Documents API](https://developer.chrome.com/docs/extensions/reference/api/offscreen)
- [WebGPU — Chrome for Developers](https://developer.chrome.com/docs/web-platform/webgpu)
- [Transformers.js documentation](https://huggingface.co/docs/transformers.js)
- [`openai/privacy-filter` model card](https://huggingface.co/openai/privacy-filter)
- [PII Detection Chrome Extension on GitHub](https://github.com/example-org/pii-detection-chrome-extension)
