/**
 * Integration test — Redaction + Undo (Task 24.3).
 *
 * Scripted end-to-end scenario: a DOM with multiple text nodes containing
 * PII-like strings is extracted, synthetic findings are applied via the
 * `RedactionEngine`, we verify the visible text is masked, then `undo()`
 * restores the original visible text.
 *
 * Requirements validated: 13.3 (length-preserving mask), 13.6 (Undo
 * restores original).
 */

import { afterAll, beforeAll, describe, expect, test } from 'vitest';

import {
  extractVisibleText,
} from '@content/dom/text-extractor';
import {
  RedactionEngine,
  type RedactSpan,
} from '@content/dom/redaction-engine';
import { PII_CATEGORIES } from '@shared/finding';

// ---------------------------------------------------------------------------
// jsdom visibility stubs
// ---------------------------------------------------------------------------
// Same trick as text-extractor.test.ts: force `offsetParent` non-null and
// return a 1x1 bounding rect so the extractor's invisibility branch does
// not reject every node under jsdom's layout-less rendering.

let originalOffsetParent: PropertyDescriptor | undefined;
let originalGetBoundingClientRect:
  | typeof HTMLElement.prototype.getBoundingClientRect
  | undefined;

beforeAll(() => {
  originalOffsetParent = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    'offsetParent',
  );
  Object.defineProperty(HTMLElement.prototype, 'offsetParent', {
    configurable: true,
    get() {
      return document.body;
    },
  });
  originalGetBoundingClientRect =
    HTMLElement.prototype.getBoundingClientRect;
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
  if (originalOffsetParent !== undefined) {
    Object.defineProperty(
      HTMLElement.prototype,
      'offsetParent',
      originalOffsetParent,
    );
  }
  if (originalGetBoundingClientRect !== undefined) {
    HTMLElement.prototype.getBoundingClientRect =
      originalGetBoundingClientRect;
  }
});

// ---------------------------------------------------------------------------
// Test
// ---------------------------------------------------------------------------

const ALL_CATEGORIES_ENABLED = new Set(PII_CATEGORIES);

describe('Integration: redact + undo (Task 24.3)', () => {
  test('DOM mutates to masked text; undo restores original visible text', () => {
    // Build a small article with three distinct PII-like substrings across
    // multiple text nodes. Each PII string lives in its own text node so
    // offset entries map 1:1 to findings.
    const root = document.createElement('article');
    const p1 = document.createElement('p');
    p1.appendChild(document.createTextNode('Contact '));
    p1.appendChild(document.createTextNode('John Doe'));
    p1.appendChild(document.createTextNode(' at '));
    p1.appendChild(document.createTextNode('alice@example.com'));
    p1.appendChild(document.createTextNode('.'));
    const p2 = document.createElement('p');
    p2.appendChild(document.createTextNode('Phone: '));
    p2.appendChild(document.createTextNode('555-0101'));
    p2.appendChild(document.createTextNode('.'));
    root.append(p1, p2);
    document.body.appendChild(root);

    try {
      // --- Snapshot the original visible text -------------------------
      const before = extractVisibleText(root);
      const originalText = before.text;
      expect(originalText).toContain('John Doe');
      expect(originalText).toContain('alice@example.com');
      expect(originalText).toContain('555-0101');

      // --- Build synthetic findings that each target a single text node
      // by exact offset-entry alignment. This also matches how the real
      // pipeline would look up a node when the span is inside one node.
      const findOffsetForValue = (value: string): RedactSpan => {
        for (const entry of before.offsets) {
          const node = before.nodes.get(entry.nodeId);
          if (node?.nodeValue === value) {
            return {
              start: entry.start,
              end: entry.end,
              pii_category: 'secret',
            };
          }
        }
        throw new Error(`no offset entry for value: ${value}`);
      };
      const findings: RedactSpan[] = [
        { ...findOffsetForValue('John Doe'), pii_category: 'private_person' },
        {
          ...findOffsetForValue('alice@example.com'),
          pii_category: 'private_email',
        },
        { ...findOffsetForValue('555-0101'), pii_category: 'private_phone' },
      ];

      // --- Redact ------------------------------------------------------
      const engine = new RedactionEngine();
      const result = engine.redact(before, findings, {
        maskingCharacter: '*',
        alsoRedactInputFields: false,
        enabledCategories: ALL_CATEGORIES_ENABLED,
      });
      expect(result.redacted).toBe(3);
      // matched_text captured pre-mutation (Req 13.8, covered by Property 18
      // elsewhere — re-asserted here to document the integration contract).
      expect(result.matched.map((m) => m.matchedText)).toEqual([
        'John Doe',
        'alice@example.com',
        '555-0101',
      ]);

      // --- Visible text is masked (Req 13.3) --------------------------
      const afterRedact = extractVisibleText(root).text;
      expect(afterRedact).not.toContain('John Doe');
      expect(afterRedact).not.toContain('alice@example.com');
      expect(afterRedact).not.toContain('555-0101');
      // Length preserved overall: equal-length strings went in, equal-length
      // masks came out (implied by the mask being length-preserving per span).
      expect(afterRedact.length).toBe(originalText.length);
      // Every PII region is now '*' characters — exactly match-length.
      expect(afterRedact).toContain('*'.repeat('John Doe'.length));
      expect(afterRedact).toContain(
        '*'.repeat('alice@example.com'.length),
      );
      expect(afterRedact).toContain('*'.repeat('555-0101'.length));

      // --- Undo (Req 13.6) --------------------------------------------
      const restored = engine.undo();
      expect(restored).toBe(3);

      const afterUndo = extractVisibleText(root).text;
      expect(afterUndo).toBe(originalText);
    } finally {
      root.remove();
    }
  });
});
