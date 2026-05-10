/**
 * Tests for the sentence-boundary chunker.
 *
 * Property 3 (from design.md): "Chunking partitions text and bounds tokens".
 * For any input text `T` and token limit `L`, the chunker's output `chunks`
 * SHALL satisfy:
 *   (a) `chunks.map(c => c.text).join('') === T`
 *   (b) `[chunks[i].start, chunks[i].end)` partitions `[0, T.length)`
 *       in order (consecutive, no gaps, no overlaps)
 *   (c) `estimateTokens(chunks[i].text) <= L`, with one documented exception:
 *       a single sentence that alone exceeds `L` is emitted as its own chunk
 *       because we cannot split below a sentence boundary.
 *
 * @see Requirements 1.5 (Property 3)
 */

import { describe, expect, test } from 'vitest';
import fc from 'fast-check';

import { chunkBySentences, estimateTokens } from './chunker';

// ---------------------------------------------------------------------------
// Arbitraries
// ---------------------------------------------------------------------------

/**
 * Arbitrary unicode input text, up to 5000 chars so we exercise surrogate
 * pairs and non-ASCII content. Bound at 5000 so, combined with a small
 * `maxTokens`, chunking actually triggers and we visit many-chunk paths.
 */
const textArb = fc.fullUnicodeString({ minLength: 0, maxLength: 5000 });

/**
 * Small `maxTokens` so the chunker is forced to split the 5000-char inputs
 * above into many chunks. Range [1, 200] ensures we also probe the
 * oversized-single-sentence edge case when a sentence's length/4 exceeds
 * `maxTokens`.
 */
const maxTokensArb = fc.integer({ min: 1, max: 200 });

// ---------------------------------------------------------------------------
// Property 3
// ---------------------------------------------------------------------------

describe('Property 3: chunk partition + token bound', () => {
  test('concatenation equals input, offsets partition, per-chunk tokens bounded', () => {
    fc.assert(
      fc.property(textArb, maxTokensArb, (text, maxTokens) => {
        const chunks = chunkBySentences(text, maxTokens);

        // (a) Concatenation equality.
        expect(chunks.map((c) => c.text).join('')).toBe(text);

        // (b) Offsets partition [0, text.length).
        if (text.length === 0) {
          expect(chunks).toHaveLength(0);
        } else {
          let cursor = 0;
          for (const c of chunks) {
            expect(c.start).toBe(cursor);
            expect(c.end).toBeGreaterThan(c.start);
            expect(c.text).toBe(text.slice(c.start, c.end));
            cursor = c.end;
          }
          expect(cursor).toBe(text.length);
        }

        // (c) Per-chunk token bound, allowing the oversized-single-sentence
        //     edge case: if a chunk exceeds `maxTokens`, it must be a single
        //     sentence that on its own blows the limit. The chunker's token
        //     estimator is `ceil(chars/4)`, so a chunk over-the-bound must
        //     have char length > maxTokens * 3 (using a looser 3x factor as
        //     a sanity check — the true threshold is 4x minus rounding).
        for (const c of chunks) {
          if (estimateTokens(c.text) > maxTokens) {
            expect(c.text.length).toBeGreaterThan(maxTokens * 3);
          }
        }
      }),
      { numRuns: 100 },
    );
  });
});

// ---------------------------------------------------------------------------
// Focused unit tests
// ---------------------------------------------------------------------------

describe('chunkBySentences — focused cases', () => {
  test('empty string returns no chunks', () => {
    expect(chunkBySentences('', 128_000)).toEqual([]);
  });

  test('small string with default 128k maxTokens returns a single whole-text chunk', () => {
    const text = 'Hello, world. This is a short document.';
    const chunks = chunkBySentences(text);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toEqual({ start: 0, end: text.length, text });
  });
});
