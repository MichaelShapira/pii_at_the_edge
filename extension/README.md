# PII Detection Chrome Extension

Manifest V3 extension that detects PII in web page text locally using
the `openai/privacy-filter` token-classification model via
Transformers.js + WebGPU, optionally redacts findings in the DOM, and
uploads Parquet findings to S3. See
**[`../README.md`](../README.md)** for the full project overview and
deployment walkthrough.

## Layout

```
extension/
  .env.example              build-time config template (committed)
  .env                      your deployment config (git-ignored)
  manifest.json             MV3 manifest; CSP has VITE_* placeholders substituted at build
  vite.config.ts            loads .env, templates manifest, copies ORT WASM
  src/
    background/             service worker (orchestrator, upload, policy)
      service-worker.ts     root of the SW
      policy-client.ts      GET /policy with 15-min cache
      accumulate-buffer.ts  per-tab chat-message buffer
    offscreen/              WebGPU inference via Transformers.js
    content/
      dom/                  text extractor (incl. shadow roots + input values),
                            redaction engine (live-DOM fallback + MutationObserver)
      model/                PrivacyFilter wrapper, chunker, operating points
      triggers/             icon/enter/menu/shortcut/submit dispatcher
    popup/                  counts + Undo + S3/demo links + upload telemetry
    options/                Settings_Panel (incl. test-page URL field)
    upload/                 parquet-writer, s3-uploader, offline-queue, partition-path
    auth/                   pkce-client, AES-GCM/HKDF token-store, staleness
    shared/                 types, settings, messages, finding, config
  assets/
    model/                  bundled model weights (env.allowLocalModels path)
    icons/                  toolbar icons
```

## Scripts

```bash
npm install
npm run typecheck   # tsc --noEmit
npm test            # vitest --run (59 unit + property-based tests)
npm run build       # vite build -> dist/
npm run package     # build + zip dist/ -> extension-<version>.zip
npm run e2e         # Playwright E2E (requires a built extension)
```

## Configuration

Deployment-specific values are read from `extension/.env` at build
time and inlined by Vite. Keys all prefixed `VITE_`:

| Key | Source |
|---|---|
| `VITE_COGNITO_DOMAIN` | `PiiCognito.CognitoDomain` CFN output |
| `VITE_COGNITO_CLIENT_ID` | `PiiCognito.UserPoolClientId` |
| `VITE_COGNITO_IDENTITY_POOL_ID` | `PiiCognito.IdentityPoolId` |
| `VITE_COGNITO_USER_POOL_ID` | `PiiCognito.UserPoolId` |
| `VITE_AWS_REGION` | e.g. `us-east-1` |
| `VITE_S3_BUCKET` | `PiiStorage.FindingsBucketName` |
| `VITE_KMS_KEY_ARN` | `PiiStorage.FindingsKeyArn` |
| `VITE_POLICY_API_URL` | `PiiPolicy.PolicyApiUrl` (optional; empty disables org policies) |

`manifest.json` contains `__COGNITO_DOMAIN__` / `__AWS_REGION__`
placeholders in the CSP's `connect-src` directive; `vite.config.ts`
substitutes them at build time using the env values above. The built
`dist/manifest.json` has the real values and no placeholders.

## Development

1. Copy `.env.example` → `.env` and fill in from CDK outputs.
2. `npm run build`.
3. Load `dist/` as an unpacked extension at `chrome://extensions`
   (Developer mode → Load unpacked).

The default keyboard shortcut for `scan_pii` is `Ctrl+Shift+P`
(`Cmd+Shift+P` on macOS), reassignable at
`chrome://extensions/shortcuts`.

## Tests

All 19 correctness properties defined in `../.kiro/specs/pii-detection-chrome-extension/design.md`
have matching `fast-check` tests under `src/**/*.test.ts`, each running
at least 100 iterations. Property 14 (length-preserving redaction) and
Property 15 (input-field opt-in) are the most load-bearing for SPA
correctness since the redaction engine's live-DOM fallback and
MutationObserver both have to respect them.
