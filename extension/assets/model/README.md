# Model weights (`assets/model/`)

This directory is where the `openai/privacy-filter` token-classification
model weights are cached for local, offline loading by Transformers.js.

## Why no `.onnx` files are committed

The ONNX-quantized weights for `openai/privacy-filter` are multi-gigabyte
and change independently from this repository's code. Committing them
would balloon clone size and make the extension source repository
effectively un-reviewable. Instead, the weights are **downloaded on first
use** and cached by the browser, and the directory is kept in the tree
only so the Chrome Extension's `web_accessible_resources` entry
(`assets/model/*` in `manifest.json`) always resolves.

## How loading is configured

`src/content/model/privacy-filter.ts` configures Transformers.js at
pipeline init time with:

```ts
env.allowLocalModels = true;
env.allowRemoteModels = true;
env.localModelPath = chrome.runtime.getURL('assets/model/');
```

On first scan:

1. Transformers.js looks for the weights under
   `chrome-extension://<id>/assets/model/openai/privacy-filter/...` —
   this directory.
2. If they are absent (the default for a fresh install), it falls back
   to downloading them from the Hugging Face Hub, reporting progress via
   the `progress_callback` wired into `PrivacyFilter.onProgress`.
3. The browser caches the downloaded assets for subsequent scans.

## Shipping pre-bundled weights (optional)

If a deployment wants to ship with pre-warmed weights (e.g. to support
fully offline first-run), drop the model folder produced by
`transformers-cli` / `optimum-cli` under:

```
extension/assets/model/openai/privacy-filter/
```

and the same `env.localModelPath` resolution will pick them up without
any code change. The build pipeline (`vite.config.ts`) copies everything
under `extension/assets/` into the packaged extension as-is.

## Related

- `src/content/model/privacy-filter.ts` — Transformers.js wrapper.
- `src/content/model/operating-points.ts` — Operating_Point → Viterbi
  bias lookup applied on every `classify()` call.
- `manifest.json` — declares `assets/model/*` in
  `web_accessible_resources`.
