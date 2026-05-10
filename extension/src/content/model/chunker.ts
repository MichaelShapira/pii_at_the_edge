/**
 * Sentence-boundary chunker for the Privacy_Filter model's 128k-token context
 * window.
 *
 * Design (see design.md → "Chunking for >128k tokens"):
 *   1. Segment the input into sentences using `Intl.Segmenter` with
 *      `granularity: 'sentence'`; fall back to a regex on `[.!?]+\s+` when
 *      `Intl.Segmenter` is unavailable.
 *   2. Estimate tokens as `Math.ceil(chars / 4)` — a coarse heuristic that
 *      matches the model's approximate subword ratio.
 *   3. Greedily pack consecutive sentences into chunks of at most `maxTokens`
 *      tokens, breaking only at sentence boundaries.
 *   4. Each chunk records `[start, end)` in the ORIGINAL text's character
 *      coordinates so downstream model spans (chunk-local) can be translated
 *      back to global coordinates by adding `chunk.start`.
 *
 * Invariants (see Correctness Property 3):
 *   - `chunks.map(c => c.text).join('') === text`
 *   - `[chunks[i].start, chunks[i].end)` partitions `[0, text.length)`:
 *     consecutive, no gaps, no overlaps.
 *   - `estimateTokens(chunks[i].text) <= maxTokens`, except when a single
 *     sentence alone exceeds `maxTokens` (we cannot split at sentence
 *     boundaries below a sentence).
 *
 * Implements Requirement 1.5.
 */

export interface Chunk {
  /** Global character offset (inclusive) into the original text. */
  start: number;
  /** Global character offset (exclusive) into the original text. */
  end: number;
  /** `text.slice(start, end)`, exposed for convenience. */
  text: string;
}

/**
 * Coarse token-count estimate: 4 characters per token. Good enough for
 * packing decisions; the model tokenizer is consulted at inference time if
 * precision is ever needed.
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

interface SentenceRange {
  start: number;
  end: number;
}

/**
 * Segment `text` into sentence ranges. Returns a partition of
 * `[0, text.length)` — consecutive ranges, no gaps, no overlaps.
 *
 * Uses `Intl.Segmenter` when available; otherwise falls back to a regex that
 * splits on `[.!?]+\s+` and attaches the delimiter to the preceding sentence.
 */
function segmentSentences(text: string): SentenceRange[] {
  if (text.length === 0) return [];

  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    const segmenter = new Intl.Segmenter(undefined, { granularity: 'sentence' });
    const ranges: SentenceRange[] = [];
    let prevIndex = -1;
    for (const seg of segmenter.segment(text)) {
      if (prevIndex >= 0) {
        ranges.push({ start: prevIndex, end: seg.index });
      }
      prevIndex = seg.index;
    }
    if (prevIndex >= 0) {
      ranges.push({ start: prevIndex, end: text.length });
    }
    return ranges;
  }

  // Regex fallback: preserve the delimiter on the preceding sentence so that
  // concatenating sentence slices reproduces `text` exactly.
  const re = /[.!?]+\s+/g;
  const ranges: SentenceRange[] = [];
  let s = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const end = m.index + m[0].length;
    ranges.push({ start: s, end });
    s = end;
  }
  if (s < text.length) {
    ranges.push({ start: s, end: text.length });
  }
  return ranges;
}

/**
 * Split `text` into chunks at sentence boundaries, each bounded by
 * `maxTokens` tokens (except for a single sentence that alone exceeds the
 * limit — emitted as its own chunk since we cannot split below a sentence).
 *
 * @param text      The input text (already assembled from the DOM extractor).
 * @param maxTokens Max tokens per chunk; must be >= 1. Defaults to 128,000
 *                  matching the Privacy_Filter model's context window.
 */
export function chunkBySentences(text: string, maxTokens: number = 128_000): Chunk[] {
  if (maxTokens < 1) {
    throw new RangeError(`maxTokens must be >= 1, got ${maxTokens}`);
  }
  if (text.length === 0) return [];

  // Fast path: whole text fits in one chunk.
  if (estimateTokens(text) <= maxTokens) {
    return [{ start: 0, end: text.length, text }];
  }

  const sentences = segmentSentences(text);
  const chunks: Chunk[] = [];

  let chunkStart = -1;
  let chunkEnd = -1;
  let chunkTokens = 0;

  const flush = (): void => {
    if (chunkStart < 0) return;
    chunks.push({
      start: chunkStart,
      end: chunkEnd,
      text: text.slice(chunkStart, chunkEnd),
    });
    chunkStart = -1;
    chunkEnd = -1;
    chunkTokens = 0;
  };

  for (const range of sentences) {
    const sentenceTokens = estimateTokens(text.slice(range.start, range.end));

    // If the running chunk is non-empty and adding this sentence would
    // overflow the limit, flush first.
    if (chunkStart >= 0 && chunkTokens + sentenceTokens > maxTokens) {
      flush();
    }

    if (chunkStart < 0) {
      chunkStart = range.start;
      chunkEnd = range.end;
      chunkTokens = sentenceTokens;
    } else {
      chunkEnd = range.end;
      chunkTokens += sentenceTokens;
    }

    // Oversized-single-sentence edge case: one sentence alone exceeds
    // maxTokens. Emit it as its own chunk and continue.
    if (chunkTokens > maxTokens) {
      flush();
    }
  }

  flush();
  return chunks;
}
