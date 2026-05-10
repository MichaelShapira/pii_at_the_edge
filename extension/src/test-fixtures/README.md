# Model-output fixtures

This directory holds raw output from the fine-tuned
`openai/privacy-filter` model captured during real scans. Unit tests
replay those captures through the post-processing pipeline
(`mapEntityToCategory` → `mergeAdjacentSpans` → `expandAwsCredentialSpans`
→ `RedactionEngine`) so regressions in that code surface immediately,
without having to load the 2.7 GB fp16 ONNX model at test time.

## Capturing a fresh fixture

1. Load the extension (`privacy/extension/dist/`), sign in, select
   **Fine-tuned** in Options.
2. Open the demo page and run a scan.
3. When it finishes, open the test-page DevTools console and run:
   ```js
   copy(JSON.stringify(window.__PII_DEBUG__, null, 2));
   ```
4. Paste the clipboard into `section7.model-output.json` in this
   directory. The file is **gitignored** (see `.gitignore`) — it
   must be recreated locally after a `git clean` or clone.

## Schema

```jsonc
{
  "capturedAt": "2026-05-04T17:30:00Z",
  "chunks": [
    {
      "chunkStart": 0,
      "chunkText": "...extracted text the model saw...",
      "rawSpans": [
        {
          "entity_group": "aws_credentials",
          "score": 0.9178,
          "word": " AKIA_EXAMPLE_REDACTED",
          "start": 1280,
          "end": 1302
        }
      ]
    }
  ]
}
```

`chunkStart` is the global offset into the extracted page text at which
this chunk begins — the SpanFinding produced downstream adds it to
every span's local offsets.

## What tests can check

With a fixture in place, `redaction-section7-trace.test.ts` replays the
pipeline over the real spans and asserts:

- All AWS credentials listed in the Section 7 HTML get masked.
- No unrelated content gets masked (no false positives).
- Merging doesn't fuse two separate entities together.
- Expansion grows undersized model fragments to cover the full token.

Re-run the suite after any code change with `npx vitest --run`.
