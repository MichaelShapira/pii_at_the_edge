/**
 * Merge adjacent spans of the same `pii_category` into single spans.
 *
 * Required because Transformers.js `aggregation_strategy: 'simple'`
 * understands BIO but not BIOES: `E-` (end) and `S-` (single) tokens
 * become their own groups, fragmenting a single entity (e.g. an AWS
 * access key) into 2-4 adjacent spans. Without merging, the popup
 * shows multiple tiny findings and redaction only masks parts of the
 * entity.
 *
 * Two spans are considered adjacent if they share a boundary or the
 * gap between them contains only whitespace. Confidence is min-pooled
 * across merged spans (the weakest link is the honest confidence of
 * the whole).
 *
 * Pure function. Input `spans` does not have to be sorted; the
 * returned list is sorted by start offset.
 */

import type { SpanFinding } from '@content/model/privacy-filter';

/**
 * Maximum number of whitespace characters allowed between two spans
 * for them to count as adjacent for merge purposes.
 *
 * BIOES fragments produced by Transformers.js's `simple` aggregator
 * sit either at zero gap (B/I tokens run into each other) or at a
 * single-space gap (tokenizer emits a leading-space subword marker
 * for the next piece). Two distinct entities, by contrast, are always
 * separated by at least some non-whitespace punctuation or a
 * multi-character whitespace run (line breaks + indent inside HTML).
 * Cap the gap at 1 char so we don't accidentally fuse two unrelated
 * credentials that happen to both live in a whitespace-heavy context
 * like consecutive `<li>` items in a bullet list.
 */
const MAX_MERGE_GAP_CHARS = 1;

export function mergeAdjacentSpans(
  spans: SpanFinding[],
  sourceText: string,
): SpanFinding[] {
  if (spans.length <= 1) return [...spans];
  const sorted = [...spans].sort((a, b) => a.start - b.start);
  const out: SpanFinding[] = [];
  for (const s of sorted) {
    const prev = out[out.length - 1];
    const gap = prev !== undefined ? s.start - prev.end : Infinity;
    if (
      prev !== undefined &&
      prev.pii_category === s.pii_category &&
      gap >= 0 &&
      gap <= MAX_MERGE_GAP_CHARS &&
      /^\s*$/.test(sourceText.slice(prev.end, s.start))
    ) {
      // Merge into the previous span.
      prev.end = Math.max(prev.end, s.end);
      prev.matched_text = sourceText.slice(prev.start, prev.end);
      prev.confidence_score = Math.min(
        prev.confidence_score,
        s.confidence_score,
      );
    } else {
      // New span — shallow copy so we can mutate in-place above.
      out.push({ ...s });
    }
  }
  return out;
}

/**
 * Expand aws_credentials spans to cover the full surrounding run of
 * credential-like characters.
 *
 * The fine-tuned model sometimes predicts only a short substring of a
 * credential (e.g. a 2-char fragment inside a 40-char secret key)
 * because structural contexts like `<ul><li><code>` and `[default]`
 * INI blocks are underrepresented in the training set. Without this
 * expansion step the UI shows the credential mostly unmasked — which
 * defeats the purpose of catching the finding in the first place.
 *
 * The heuristic is intentionally narrow:
 *   - Only applied to the `aws_credentials` category.
 *   - "Credential-like chars" = alphanumeric + `/+=_-`, the alphabet
 *     that covers IAM/STS access keys, SHA/base64 secret access keys,
 *     STS session tokens, and ARN-embedded IDs.
 *   - We extend symmetrically out from the span's (start, end) until
 *     we hit a non-credential char on each side.
 *   - The expanded span's `matched_text` is rebuilt from the
 *     post-expansion byte range so downstream consumers see the full
 *     redacted value.
 *
 * Idempotent: running it twice is safe because the second pass finds
 * the same boundaries.
 */
const CRED_CHAR_RE = /[A-Za-z0-9/+=_-]/;

export function expandAwsCredentialSpans(
  spans: SpanFinding[],
  sourceText: string,
): SpanFinding[] {
  return spans.map((s) => {
    if (s.pii_category !== 'aws_credentials') return s;
    let start = s.start;
    let end = s.end;
    // Walk left while the previous char is credential-like.
    while (start > 0 && CRED_CHAR_RE.test(sourceText[start - 1] ?? '')) {
      start -= 1;
    }
    // Walk right while the next char is credential-like.
    while (end < sourceText.length && CRED_CHAR_RE.test(sourceText[end] ?? '')) {
      end += 1;
    }
    if (start === s.start && end === s.end) return s;
    return {
      ...s,
      start,
      end,
      matched_text: sourceText.slice(start, end),
    };
  });
}
