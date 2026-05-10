/**
 * Tests for the Transformers.js Privacy_Filter wrapper.
 *
 * Property 2 (from design.md): "Findings filter respects enabled
 * categories". For any synthetic raw-span list emitted by the underlying
 * pipeline and any Settings_Panel-selected enabled-category set, every
 * finding returned by `PrivacyFilter.classify()` SHALL have a
 * `pii_category` that is a member of the enabled set.
 *
 * Strategy:
 *   - Mock `@huggingface/transformers` so `pipeline()` returns a stub
 *     whose raw-span output is controlled per-test via a hoisted shared
 *     state object (`state.fake`). `vi.hoisted` is required because
 *     `vi.mock` is hoisted above normal module-scope `let` declarations.
 *   - Generate raw spans with `score` in `[0.7, 1.0]` so the bias
 *     threshold never fires; combined with the `high_recall` preset
 *     (bias = -2.0) this guarantees the category-filter invariant is
 *     tested in isolation from the score threshold.
 *   - Include a few out-of-vocabulary entity labels (`'UNKNOWN_LABEL'`)
 *     in the generator so we also cover the label-normalization path.
 *
 * Also includes a focused unit test for `mapEntityToCategory` covering
 * BIO prefixes, case variations, unknown labels, and the empty string.
 *
 * @see Requirements 1.2, 2.3, 13.4, 14.9 (Property 2)
 */

import { beforeEach, describe, expect, test, vi } from 'vitest';
import fc from 'fast-check';

import { PII_CATEGORIES, type PiiCategory } from '@shared/finding';

// ---------------------------------------------------------------------------
// Transformers.js mock
// ---------------------------------------------------------------------------

/**
 * Shared state the hoisted `vi.mock` factory closes over. `state.fake`
 * is the raw-span array the stub pipeline returns; tests mutate it
 * before invoking `classify()` to shape each run's input.
 */
interface RawSpan {
  entity_group: string;
  score: number;
  word: string;
  start: number;
  end: number;
}

const state = vi.hoisted(() => ({ fake: [] as RawSpan[] }));

vi.mock('@huggingface/transformers', () => ({
  env: {
    allowLocalModels: false,
    allowRemoteModels: true,
    localModelPath: '',
  },
  // The factory returns an async callable that closes over `state.fake`,
  // so each `classify()` invocation sees the value `state.fake` had at
  // call time (not at mock-construction time).
  pipeline: async () => {
    return async (_text: string): Promise<RawSpan[]> => state.fake;
  },
}));

// Import AFTER the mock is registered so the dynamic import inside
// `initialize()` picks up the stubbed module.
import {
  PrivacyFilter,
  mapEntityToCategory,
} from './privacy-filter';

// ---------------------------------------------------------------------------
// Arbitraries
// ---------------------------------------------------------------------------

/**
 * Arbitrary entity label. Mostly drawn from the documented category
 * list (both raw and BIO-prefixed forms) so the property exercises
 * labels that genuinely map to a `PiiCategory`; a sentinel
 * `'UNKNOWN_LABEL'` is mixed in so we also cover the drop-on-no-match
 * branch. Uppercase variants are included because the real model emits
 * uppercase BIO labels.
 */
const entityLabelArb = fc.constantFrom<string>(
  ...PII_CATEGORIES,
  ...PII_CATEGORIES.map((c) => c.toUpperCase()),
  ...PII_CATEGORIES.map((c) => `B-${c.toUpperCase()}`),
  ...PII_CATEGORIES.map((c) => `I-${c.toUpperCase()}`),
  'UNKNOWN_LABEL',
);

/**
 * Arbitrary raw span emitted by the stub pipeline. `score` is bounded
 * to `[0.7, 1.0]` so every span comfortably clears the
 * `EFFECTIVE_SCORE_THRESHOLD = 0.5` threshold once the `high_recall`
 * bias (-2.0 * 0.1 = -0.2) is applied; this isolates the category
 * filter from the score gate.
 */
const rawSpanArb: fc.Arbitrary<RawSpan> = fc.record({
  entity_group: entityLabelArb,
  score: fc.float({ min: Math.fround(0.7), max: Math.fround(1.0), noNaN: true }),
  word: fc.string(),
  start: fc.nat({ max: 10_000 }),
  end: fc.nat({ max: 10_000 }),
});

/** Up to 30 raw spans per iteration to keep iteration cost bounded. */
const rawSpansArb = fc.array(rawSpanArb, { minLength: 0, maxLength: 30 });

/**
 * Arbitrary subset of the 8 supported categories (including the empty
 * set and the full set). Returned as a fresh array each run; tests
 * wrap it in `new Set<PiiCategory>()` before passing to the filter.
 */
const enabledCategoriesArb = fc.subarray([...PII_CATEGORIES], {
  minLength: 0,
  maxLength: PII_CATEGORIES.length,
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('PrivacyFilter', () => {
  beforeEach(() => {
    state.fake = [];
  });

  // Property 2
  test('Property 2: no emitted finding has a disabled category', async () => {
    await fc.assert(
      fc.asyncProperty(
        rawSpansArb,
        enabledCategoriesArb,
        async (spans, enabled) => {
          state.fake = spans;
          const pf = new PrivacyFilter({
            operatingPoint: 'high_recall',
            enabledCategories: new Set<PiiCategory>(enabled),
          });
          await pf.initialize();
          const out = await pf.classify('irrelevant');

          for (const f of out) {
            expect(enabled).toContain(f.pii_category);
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  test('mapEntityToCategory handles BIOES prefixes and case variations', () => {
    expect(mapEntityToCategory('B-ACCOUNT_NUMBER')).toBe('account_number');
    expect(mapEntityToCategory('I-PRIVATE_EMAIL')).toBe('private_email');
    expect(mapEntityToCategory('secret')).toBe('secret');
    expect(mapEntityToCategory('B-AWS_CREDENTIALS')).toBe('aws_credentials');
    expect(mapEntityToCategory('AWS_CREDENTIALS')).toBe('aws_credentials');
    // BIOES End and Single prefixes (fine-tuned model variant).
    expect(mapEntityToCategory('E-aws_credentials')).toBe('aws_credentials');
    expect(mapEntityToCategory('S-aws_credentials')).toBe('aws_credentials');
    expect(mapEntityToCategory('E-secret')).toBe('secret');
    expect(mapEntityToCategory('UNKNOWN')).toBeNull();
    expect(mapEntityToCategory('')).toBeNull();
  });
});
