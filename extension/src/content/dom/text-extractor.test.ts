/**
 * Property-based tests for the DOM text extractor.
 *
 * Property 1 (from design.md): "DOM text extraction equals visible text".
 * For any DOM tree mixing visible and hidden nodes, {@link extractVisibleText}
 * SHALL return text equal to the in-order concatenation of the `nodeValue`
 * of visible text nodes, and its `offsets` array SHALL partition
 * `[0, text.length)` with consecutive, non-overlapping ranges.
 *
 * @see Requirements 1.1 (Property 1)
 *
 * Notes on running under jsdom:
 *   jsdom does not perform layout, so `HTMLElement.offsetParent` is always
 *   `null` and `getBoundingClientRect()` always returns zeros. Without a
 *   stub, the extractor's rect-based invisibility branch would reject every
 *   text node and the property would be vacuous. We patch both to make
 *   every element "visible" in the layout sense, leaving the explicit
 *   ancestor skip rules (`<script>`, `<style>`, `<noscript>`, `[hidden]`,
 *   `[aria-hidden="true"]`) as the sole source of hiding.
 */

import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import fc from 'fast-check';

import { extractVisibleText } from './text-extractor';

// ---------------------------------------------------------------------------
// jsdom visibility stubs
// ---------------------------------------------------------------------------

let originalOffsetParentDescriptor: PropertyDescriptor | undefined;
let originalGetBoundingClientRect:
  | typeof HTMLElement.prototype.getBoundingClientRect
  | undefined;
let consoleErrorSpy: ReturnType<typeof vi.spyOn> | undefined;

beforeAll(() => {
  originalOffsetParentDescriptor = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    'offsetParent',
  );
  Object.defineProperty(HTMLElement.prototype, 'offsetParent', {
    configurable: true,
    get() {
      // Returning the body for every element makes `offsetParent !== null`,
      // which the extractor treats as "in the layout" and thus visible.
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

  // Silence jsdom's "Could not parse CSS stylesheet" chatter that fires when
  // arbitrary random text is inserted under a <style> node. The extractor's
  // behaviour is unaffected by style parsing; the warning is noise only.
  consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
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
  if (consoleErrorSpy !== undefined) {
    consoleErrorSpy.mockRestore();
  }
});

// ---------------------------------------------------------------------------
// Arbitrary: synthetic DOM descriptions
// ---------------------------------------------------------------------------

type DomDesc =
  | { kind: 'text'; value: string }
  | {
      kind: 'element';
      tag: 'div' | 'span' | 'p' | 'article';
      hidden?: boolean;
      ariaHidden?: boolean;
      children: DomDesc[];
    }
  | {
      kind: 'excluded';
      tag: 'script' | 'style' | 'noscript';
      children: DomDesc[];
    };

const MAX_DEPTH = 4;
const MAX_CHILDREN = 4;

const textArb: fc.Arbitrary<DomDesc> = fc
  .string({ minLength: 0, maxLength: 8 })
  .map((value) => ({ kind: 'text', value }) as DomDesc);

function domArbOfDepth(depth: number): fc.Arbitrary<DomDesc> {
  if (depth <= 0) return textArb;
  const child = domArbOfDepth(depth - 1);
  const childrenArb = fc.array(child, { minLength: 0, maxLength: MAX_CHILDREN });
  const elementArb: fc.Arbitrary<DomDesc> = fc
    .record({
      tag: fc.constantFrom('div', 'span', 'p', 'article') as fc.Arbitrary<
        'div' | 'span' | 'p' | 'article'
      >,
      // ~30% chance for each hiding flag.
      hidden: fc.integer({ min: 0, max: 9 }).map((n) => n < 3),
      ariaHidden: fc.integer({ min: 0, max: 9 }).map((n) => n < 3),
      children: childrenArb,
    })
    .map(
      ({ tag, hidden, ariaHidden, children }) =>
        ({
          kind: 'element',
          tag,
          hidden,
          ariaHidden,
          children,
        }) as DomDesc,
    );
  const excludedArb: fc.Arbitrary<DomDesc> = fc
    .record({
      tag: fc.constantFrom('script', 'style', 'noscript') as fc.Arbitrary<
        'script' | 'style' | 'noscript'
      >,
      children: childrenArb,
    })
    .map(
      ({ tag, children }) =>
        ({ kind: 'excluded', tag, children }) as DomDesc,
    );
  // Bias toward elements so trees have structure; still allow raw text and
  // the occasional excluded subtree.
  return fc.oneof(
    { arbitrary: elementArb, weight: 6 },
    { arbitrary: textArb, weight: 3 },
    { arbitrary: excludedArb, weight: 1 },
  );
}

const domArb: fc.Arbitrary<DomDesc> = domArbOfDepth(MAX_DEPTH);

// ---------------------------------------------------------------------------
// Materializer + reference implementation
// ---------------------------------------------------------------------------

function materialize(desc: DomDesc, parent: HTMLElement): void {
  if (desc.kind === 'text') {
    parent.appendChild(document.createTextNode(desc.value));
    return;
  }
  if (desc.kind === 'element') {
    const el = document.createElement(desc.tag);
    if (desc.hidden === true) el.setAttribute('hidden', '');
    if (desc.ariaHidden === true) el.setAttribute('aria-hidden', 'true');
    parent.appendChild(el);
    for (const c of desc.children) materialize(c, el);
    return;
  }
  // Excluded tag: <script>/<style>/<noscript>. Build it structurally so the
  // extractor's ancestor check sees the real tagName; we must avoid using
  // `innerHTML` / `text` which would stringify content.
  const el = document.createElement(desc.tag);
  parent.appendChild(el);
  for (const c of desc.children) materialize(c, el);
}

/**
 * Reference extractor. DFS over `root`'s subtree; mirrors the extractor's
 * ancestor-based skip rules (but not the rect-based invisibility branch,
 * which we have neutralised in `beforeAll`).
 */
function expectedVisibleText(root: Element): string {
  const buf: string[] = [];
  walk(root, buf);
  return buf.join('');
}

function isHiddenElement(el: Element): boolean {
  const tag = el.tagName;
  if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT') return true;
  if (el.hasAttribute('hidden')) return true;
  if (el.getAttribute('aria-hidden') === 'true') return true;
  return false;
}

function walk(node: Node, buf: string[]): void {
  if (node.nodeType === Node.TEXT_NODE) {
    const value = node.nodeValue;
    // Empty text nodes are skipped by the extractor; mirror that here.
    if (value !== null && value !== '') buf.push(value);
    return;
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return;
  const el = node as Element;
  if (isHiddenElement(el)) return;
  for (let c = el.firstChild; c !== null; c = c.nextSibling) {
    walk(c, buf);
  }
}

// ---------------------------------------------------------------------------
// Property 1
// ---------------------------------------------------------------------------

describe('Property 1: extractVisibleText equals visible text', () => {
  test('text concatenation matches and offsets partition [0, text.length)', () => {
    fc.assert(
      fc.property(domArb, (desc) => {
        const root = document.createElement('div');
        document.body.appendChild(root);
        try {
          materialize(desc, root);

          const { text, offsets } = extractVisibleText(root);

          // (a) Concatenation equality with the reference walker.
          expect(text).toBe(expectedVisibleText(root));

          // (b) Offsets partition [0, text.length): consecutive, no gaps,
          //     no overlaps, every range non-empty.
          let cursor = 0;
          for (const o of offsets) {
            expect(o.start).toBe(cursor);
            expect(o.end).toBeGreaterThan(o.start);
            cursor = o.end;
          }
          expect(cursor).toBe(text.length);
        } finally {
          root.remove();
        }
      }),
      { numRuns: 100 },
    );
  });
});
