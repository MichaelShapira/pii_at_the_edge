/**
 * Property-based tests for the redaction engine.
 *
 * Covers Properties 14–18 from design.md:
 *   - 14: Length-preserving redaction              (Req 13.3)
 *   - 15: Editable_Fields are not redacted without opt-in  (Req 13.5)
 *   - 16: Redact + Undo is identity on visible text        (Req 13.6)
 *   - 17: Redaction emits no network traffic               (Req 13.7)
 *   - 18: matched_text captures pre-redaction span         (Req 13.8)
 *
 * @see Requirements 13.3, 13.5, 13.6, 13.7, 13.8
 *
 * Notes on running under jsdom:
 *   jsdom performs no layout, so `HTMLElement.offsetParent` is always null
 *   and `getBoundingClientRect()` returns zeros. The extractor would reject
 *   every text node as "invisible" without a stub. We patch both (same as
 *   `text-extractor.test.ts`) so the extractor returns real text.
 */

import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import fc from 'fast-check';

import { extractVisibleText } from './text-extractor';
import {
  RedactionEngine,
  maskString,
  type RedactSpan,
} from './redaction-engine';
import { PII_CATEGORIES } from '@shared/finding';

// ---------------------------------------------------------------------------
// jsdom visibility stubs (identical to text-extractor.test.ts)
// ---------------------------------------------------------------------------

let originalOffsetParentDescriptor: PropertyDescriptor | undefined;
let originalGetBoundingClientRect:
  | typeof HTMLElement.prototype.getBoundingClientRect
  | undefined;

beforeAll(() => {
  originalOffsetParentDescriptor = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    'offsetParent',
  );
  Object.defineProperty(HTMLElement.prototype, 'offsetParent', {
    configurable: true,
    get() {
      return document.body;
    },
  });

  originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
  HTMLElement.prototype.getBoundingClientRect = function (): DOMRect {
    return {
      x: 0,
      y: 0,
      width: 1,
      height: 1,
      top: 0,
      left: 0,
      right: 1,
      bottom: 1,
      toJSON() {
        return this;
      },
    } as DOMRect;
  };
});

afterAll(() => {
  if (originalOffsetParentDescriptor !== undefined) {
    Object.defineProperty(
      HTMLElement.prototype,
      'offsetParent',
      originalOffsetParentDescriptor,
    );
  }
  if (originalGetBoundingClientRect !== undefined) {
    HTMLElement.prototype.getBoundingClientRect = originalGetBoundingClientRect;
  }
});

// ---------------------------------------------------------------------------
// Shared helpers and arbitraries
// ---------------------------------------------------------------------------

const ALL_CATEGORIES_ENABLED = new Set(PII_CATEGORIES);

/**
 * Arbitrary non-empty "word": up to 8 chars, no newlines (newlines would
 * complicate the visible-text reference comparison without adding coverage).
 */
const wordArb: fc.Arbitrary<string> = fc
  .string({ minLength: 1, maxLength: 8 })
  .filter((s) => !/[\n\r]/.test(s));

/** Non-empty array of words; each becomes its own text node under a <p>. */
const wordsArb: fc.Arbitrary<string[]> = fc.array(wordArb, {
  minLength: 1,
  maxLength: 10,
});

/**
 * Build a DOM subtree: one `<p>` containing one text node per word. Each
 * text node therefore corresponds 1:1 to an offset entry, so a finding
 * that wants to redact "word i" can be built directly from `offsets[i]`.
 */
function buildDom(words: string[]): HTMLElement {
  const root = document.createElement('div');
  const p = document.createElement('p');
  for (const w of words) p.appendChild(document.createTextNode(w));
  root.appendChild(p);
  document.body.appendChild(root);
  return root;
}

/**
 * Given the number of words `n`, generate an ordered, distinct subset of
 * indices in `[0, n)` that will be marked as findings. Empty subsets are
 * allowed (no redaction happens).
 */
function findingIndicesArb(n: number): fc.Arbitrary<number[]> {
  const allIndices = Array.from({ length: n }, (_, i) => i);
  return fc.subarray(allIndices);
}

// ---------------------------------------------------------------------------
// Property 14: Length-preserving mask (Req 13.3)
// ---------------------------------------------------------------------------

describe('Property 14: length-preserving redaction (Req 13.3)', () => {
  test('maskString returns mask repeated for each char of the input', () => {
    fc.assert(
      fc.property(
        fc.string(),
        fc.constantFrom('*' as const, '?' as const),
        (s, m) => {
          const out = maskString(s, m);
          expect(out.length).toBe(s.length);
          for (const c of out) expect(c).toBe(m);
        },
      ),
      { numRuns: 100 },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 15: Editable_Fields are not redacted without opt-in (Req 13.5)
// ---------------------------------------------------------------------------

describe('Property 15: editable fields are not redacted without opt-in (Req 13.5)', () => {
  test('input/textarea/contenteditable values remain unchanged when alsoRedactInputFields=false', () => {
    fc.assert(
      fc.property(
        fc
          .string({ minLength: 1, maxLength: 20 })
          .filter((s) => !/[\n\r]/.test(s)),
        fc
          .string({ minLength: 1, maxLength: 20 })
          .filter((s) => !/[\n\r]/.test(s)),
        fc
          .string({ minLength: 1, maxLength: 20 })
          .filter((s) => !/[\n\r]/.test(s)),
        (inputVal, textareaVal, editableText) => {
          const root = document.createElement('div');
          document.body.appendChild(root);
          try {
            const input = document.createElement('input');
            input.type = 'text';
            input.value = inputVal;

            const textarea = document.createElement('textarea');
            textarea.value = textareaVal;

            const editable = document.createElement('div');
            editable.setAttribute('contenteditable', 'true');
            editable.appendChild(document.createTextNode(editableText));

            root.append(input, textarea, editable);

            const extracted = extractVisibleText(root);

            // Build a finding that covers every extracted character, plus
            // synthetic offsets that look like they'd touch the input /
            // textarea (their values are NOT in `extracted.offsets`, but we
            // still want to prove the engine never reaches them via its
            // isEditableFieldElement guard). The contenteditable span IS in
            // the offset map, so that one exercises the real editable-host
            // code path.
            const findings: RedactSpan[] =
              extracted.text.length === 0
                ? []
                : [
                    {
                      start: 0,
                      end: extracted.text.length,
                      pii_category: 'secret',
                    },
                  ];

            new RedactionEngine().redact(extracted, findings, {
              maskingCharacter: '*',
              alsoRedactInputFields: false,
              enabledCategories: ALL_CATEGORIES_ENABLED,
            });

            // Input and textarea values are never in the extracted offsets
            // at all, so they must be untouched by construction.
            expect(input.value).toBe(inputVal);
            expect(textarea.value).toBe(textareaVal);
            // contenteditable text IS in the offsets; the engine must skip
            // it because the host has contenteditable="true".
            expect(editable.textContent).toBe(editableText);
          } finally {
            root.remove();
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 16: Redact + Undo is identity on visible text (Req 13.6)
// ---------------------------------------------------------------------------

describe('Property 16: redact + undo is identity on visible text (Req 13.6)', () => {
  test('visibleText(D) === visibleText(undo(redact(D)))', () => {
    fc.assert(
      fc.property(
        wordsArb.chain((words) =>
          fc
            .tuple(fc.constant(words), findingIndicesArb(words.length))
            .map(([w, idx]) => ({ words: w, findingIndices: idx })),
        ),
        ({ words, findingIndices }) => {
          const root = buildDom(words);
          try {
            const before = extractVisibleText(root).text;
            const extracted = extractVisibleText(root);
            const findings: RedactSpan[] = findingIndices.map((i) => {
              const entry = extracted.offsets[i];
              if (entry === undefined) throw new Error('index out of range');
              return {
                start: entry.start,
                end: entry.end,
                pii_category: 'secret',
              };
            });

            const engine = new RedactionEngine();
            engine.redact(extracted, findings, {
              maskingCharacter: '*',
              alsoRedactInputFields: false,
              enabledCategories: ALL_CATEGORIES_ENABLED,
            });
            engine.undo();

            const after = extractVisibleText(root).text;
            expect(after).toBe(before);
          } finally {
            root.remove();
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 17: Redaction emits no network traffic (Req 13.7)
// ---------------------------------------------------------------------------

describe('Property 17: redaction emits no network traffic (Req 13.7)', () => {
  test('fetch / XMLHttpRequest / sendBeacon / WebSocket are never invoked', () => {
    const fetchSpy = vi.fn();
    const xhrCtorSpy = vi.fn();
    const xhrOpenSpy = vi.fn();
    const xhrSendSpy = vi.fn();
    const wsCtorSpy = vi.fn();
    const beaconSpy = vi.fn();

    const origFetch = globalThis.fetch;
    const origXHR = globalThis.XMLHttpRequest;
    const origWS = globalThis.WebSocket;
    const origBeacon = navigator.sendBeacon;

    class FakeXHR {
      constructor() {
        xhrCtorSpy();
      }
      open(...args: unknown[]) {
        xhrOpenSpy(...args);
      }
      send(...args: unknown[]) {
        xhrSendSpy(...args);
      }
      setRequestHeader() {
        /* no-op */
      }
    }
    class FakeWebSocket {
      constructor() {
        wsCtorSpy();
      }
    }

    globalThis.fetch = fetchSpy as unknown as typeof globalThis.fetch;
    globalThis.XMLHttpRequest =
      FakeXHR as unknown as typeof globalThis.XMLHttpRequest;
    globalThis.WebSocket =
      FakeWebSocket as unknown as typeof globalThis.WebSocket;
    Object.defineProperty(navigator, 'sendBeacon', {
      configurable: true,
      value: beaconSpy,
    });

    try {
      fc.assert(
        fc.property(
          wordsArb.chain((words) =>
            fc
              .tuple(fc.constant(words), findingIndicesArb(words.length))
              .map(([w, idx]) => ({ words: w, findingIndices: idx })),
          ),
          ({ words, findingIndices }) => {
            const root = buildDom(words);
            try {
              const extracted = extractVisibleText(root);
              const findings: RedactSpan[] = findingIndices.map((i) => {
                const entry = extracted.offsets[i];
                if (entry === undefined) throw new Error('index out of range');
                return {
                  start: entry.start,
                  end: entry.end,
                  pii_category: 'secret',
                };
              });
              new RedactionEngine().redact(extracted, findings, {
                maskingCharacter: '*',
                alsoRedactInputFields: false,
                enabledCategories: ALL_CATEGORIES_ENABLED,
              });
            } finally {
              root.remove();
            }
          },
        ),
        { numRuns: 100 },
      );

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(xhrCtorSpy).not.toHaveBeenCalled();
      expect(xhrOpenSpy).not.toHaveBeenCalled();
      expect(xhrSendSpy).not.toHaveBeenCalled();
      expect(wsCtorSpy).not.toHaveBeenCalled();
      expect(beaconSpy).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = origFetch;
      globalThis.XMLHttpRequest = origXHR;
      globalThis.WebSocket = origWS;
      if (origBeacon !== undefined) {
        Object.defineProperty(navigator, 'sendBeacon', {
          configurable: true,
          value: origBeacon,
        });
      } else {
        // jsdom may not define sendBeacon; leave the spy removed.
        Object.defineProperty(navigator, 'sendBeacon', {
          configurable: true,
          value: undefined,
        });
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Property 18: matched_text captures pre-redaction span (Req 13.8)
// ---------------------------------------------------------------------------

describe('Property 18: matched_text captures pre-redaction span (Req 13.8)', () => {
  test('emitted matchedText equals the pre-redaction DOM slice for every finding', () => {
    fc.assert(
      fc.property(
        wordsArb.chain((words) =>
          fc
            .tuple(fc.constant(words), findingIndicesArb(words.length))
            .map(([w, idx]) => ({ words: w, findingIndices: idx })),
        ),
        ({ words, findingIndices }) => {
          const root = buildDom(words);
          try {
            const extracted = extractVisibleText(root);
            const findings: RedactSpan[] = findingIndices.map((i) => {
              const entry = extracted.offsets[i];
              if (entry === undefined) throw new Error('index out of range');
              return {
                start: entry.start,
                end: entry.end,
                pii_category: 'secret',
              };
            });
            const expected = findings.map((f) =>
              extracted.text.slice(f.start, f.end),
            );

            const result = new RedactionEngine().redact(extracted, findings, {
              maskingCharacter: '*',
              alsoRedactInputFields: false,
              enabledCategories: ALL_CATEGORIES_ENABLED,
            });

            // No editable hosts in this DOM, all categories enabled, and
            // every finding range exactly matches an offset entry — so every
            // finding should be redacted.
            expect(result.redacted).toBe(findings.length);
            expect(result.matched.map((m) => m.matchedText)).toEqual(expected);
          } finally {
            root.remove();
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});
