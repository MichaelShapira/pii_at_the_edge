/**
 * Redaction engine.
 *
 * Performs length-preserving masking of PII spans in the page DOM via text-
 * node splitting, with an in-memory session undo stack. All mutations are
 * local DOM edits — this module does NOT transmit anything off the page.
 *
 * Network-egress guarantee (Task 8.3 / Requirement 13.7):
 *   This file intentionally contains no `fetch(...)`, no `XMLHttpRequest`
 *   construction, no `navigator.sendBeacon(...)` calls, and no
 *   `new WebSocket(...)`. Property 17 verifies this at test time by stubbing
 *   those APIs and asserting they were never invoked during redaction.
 *
 * Masking is length-preserving (Requirement 13.3) — a span of N characters
 * is replaced by exactly N copies of the selected Masking_Character. The
 * `matched_text` for each span is captured from the DOM *before* any
 * mutation, satisfying Requirement 13.8 (Property 18).
 *
 * Editable_Fields (`<input>`/`<textarea>`/`contenteditable="true"`) are only
 * touched when `opts.alsoRedactInputFields === true` — defense in depth for
 * Requirement 13.5 (Property 15).
 *
 * Node-resolution failures are non-fatal: if the originating text node has
 * been removed or replaced by the time redaction runs, the finding is
 * skipped and a `console.warn` is emitted per Requirement 13.9.
 */

import type {
  ExtractedText,
  TextOffset,
} from '@content/dom/text-extractor';
import type { MaskingCharacter } from '@shared/settings';
import type { PiiCategory } from '@shared/finding';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/**
 * Input to {@link RedactionEngine.redact}. Aliased for clarity at call sites:
 * callers already have an {@link ExtractedText} in hand from the text
 * extractor and pass it straight through.
 */
export type RedactionInput = ExtractedText;

/**
 * Minimal shape needed to redact a single span. Callers typically pass a
 * `SpanFinding` (which is structurally a superset), but any object carrying
 * the three fields below works.
 */
export interface RedactSpan {
  /** Global character offset (inclusive) into `ExtractedText.text`. */
  start: number;
  /** Global character offset (exclusive) into `ExtractedText.text`. */
  end: number;
  /** PII category the span was classified as. */
  pii_category: PiiCategory;
  /**
   * Optional: the matched-text string as returned by the model. When
   * provided, the engine can fall back to a live-DOM string search if
   * the stored offsets no longer resolve to a text node (happens when
   * React/Vue/etc. re-renders between extraction and redaction).
   */
  matched_text?: string;
}

/** Runtime options controlling redaction behavior. */
export interface RedactionOptions {
  /** Glyph used for length-preserving masking. */
  maskingCharacter: MaskingCharacter;
  /** If `false`, skip findings whose host is an Editable_Field (Req 13.5). */
  alsoRedactInputFields: boolean;
  /**
   * Categories currently enabled by the user. Any span whose category is
   * NOT in this set is skipped defensively (Requirement 13.4). The privacy
   * filter already applies this filter upstream; we repeat it here so the
   * redaction engine is correct in isolation regardless of caller.
   */
  enabledCategories: ReadonlySet<PiiCategory>;
}

/** Per-span redaction outcome. */
export interface RedactionMatch {
  /** The input span that was redacted. */
  span: RedactSpan;
  /** The original DOM text for the span, captured before mutation. */
  matchedText: string;
}

/** Aggregate result of a single {@link RedactionEngine.redact} call. */
export interface RedactionResult {
  /** One entry per successfully-redacted span, in input order. */
  matched: RedactionMatch[];
  /** Number of spans that were actually redacted (== matched.length). */
  redacted: number;
}

// ---------------------------------------------------------------------------
// Undo entries (internal)
// ---------------------------------------------------------------------------

/**
 * Entry recorded in the undo stack for later restoration. Two shapes:
 *  - `'text-node'`: a text node whose `nodeValue` was overwritten with
 *    mask characters. Undo restores the original `nodeValue`.
 *  - `'input-field'`: an `<input>` or `<textarea>` whose `.value` was
 *    overwritten. Undo restores the original `value`.
 */
type UndoEntry =
  | {
      kind: 'text-node';
      node: Text;
      originalText: string;
      /** Mask that was applied, for re-apply on React re-renders. */
      mask: MaskingCharacter;
      /** Local start offset of the masked slice inside the node's text. */
      localStart: number;
      /** Local end offset of the masked slice inside the node's text. */
      localEnd: number;
    }
  | {
      kind: 'input-field';
      element: HTMLInputElement | HTMLTextAreaElement;
      originalValue: string;
      mask: MaskingCharacter;
      /** Slice of `.value` that was masked, for re-apply on React re-renders. */
      needle: string;
    };

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Length-preserving mask: returns `mask` repeated `s.length` times.
 *
 * Exposed for Property 14 tests.
 */
export function maskString(s: string, mask: MaskingCharacter): string {
  return mask.repeat(s.length);
}

/** Input `type` values that are text-like and thus eligible for redaction. */
const EDITABLE_INPUT_TYPES = new Set([
  'text',
  'search',
  'email',
  'url',
  'tel',
  'password',
]);

/**
 * Returns `true` if `el` is an Editable_Field per the glossary: a text-like
 * `<input>`, any `<textarea>`, or any element with `contenteditable="true"`.
 *
 * Exported so the redaction code path and external callers share one
 * definition (e.g. Property 15 tests).
 */
export function isEditableFieldElement(el: Element | null): boolean {
  if (el === null) return false;
  // Accept contenteditable="true", contenteditable="" (bare attribute), and
  // contenteditable (no value) — all are treated as editable by browsers.
  const ce = el.getAttribute('contenteditable');
  if (ce === 'true' || ce === '' || ce === 'plaintext-only') return true;
  const tag = el.tagName;
  if (tag === 'TEXTAREA') return true;
  if (tag === 'INPUT') {
    // Default <input> type is "text" when omitted.
    const t = (el.getAttribute('type') ?? 'text').toLowerCase();
    return EDITABLE_INPUT_TYPES.has(t);
  }
  return false;
}

/**
 * Walk up from `node` and return the nearest Editable_Field ancestor, or
 * `null` if none. A text node inside a `contenteditable` subtree counts as
 * having that element as its host.
 */
function findEditableHost(
  node: Node,
): HTMLInputElement | HTMLTextAreaElement | Element | null {
  let cur: Element | null =
    node.nodeType === Node.ELEMENT_NODE
      ? (node as Element)
      : node.parentElement;
  for (; cur !== null; cur = cur.parentElement) {
    if (isEditableFieldElement(cur)) return cur;
  }
  return null;
}

/**
 * Collect the offset entries that overlap the global range `[start, end)`.
 * Returns them in document order.
 */
function offsetsOverlapping(
  offsets: readonly TextOffset[],
  start: number,
  end: number,
): TextOffset[] {
  const out: TextOffset[] = [];
  // Binary-search the first offset whose end > start.
  let lo = 0;
  let hi = offsets.length - 1;
  let firstIdx = offsets.length;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const entry = offsets[mid];
    if (entry === undefined) break;
    if (entry.end <= start) {
      lo = mid + 1;
    } else {
      firstIdx = mid;
      hi = mid - 1;
    }
  }
  for (let i = firstIdx; i < offsets.length; i++) {
    const entry = offsets[i];
    if (entry === undefined) break;
    if (entry.start >= end) break;
    out.push(entry);
  }
  return out;
}

/**
 * Walk the live DOM looking for text nodes whose `nodeValue` contains
 * `needle`, and mask **every** occurrence length-preservingly across
 * the tree (not just the first). Used as a fallback when the extractor's
 * stored offsets are stale (single-page apps like WhatsApp Web, Slack,
 * Gmail that re-render frequently, or when the model returns zero
 * offsets for RTL / mixed-script text).
 *
 * Honors the `alsoRedactInputFields` opt-in: matches inside an
 * Editable_Field host are skipped unless the opt-in is true.
 *
 * Returns `true` iff it masked at least one match anywhere in the tree.
 *
 * Normalization: the needle is trimmed of whitespace and of leading
 * `@~` / `@` mention markers that WhatsApp injects so the name inside
 * a mention still matches.
 */
function maskNeedleInLiveDOM(
  rawNeedle: string,
  mask: MaskingCharacter,
  alsoRedactInputFields: boolean,
  undoStack: UndoEntry[],
): boolean {
  if (typeof document === 'undefined') return false;

  // Try several needle variants in descending specificity. The first
  // non-empty needle that yields any match wins; we stop with that
  // needle (so we don't over-mask unrelated content with a shorter,
  // more-ambiguous variant).
  const variants = buildNeedleVariants(rawNeedle);
  const variantReport: Array<{ needle: string; matched: boolean; nodeCount: number }> = [];
  for (const needle of variants) {
    if (needle.length < 2) continue;
    let anyMatched = false;
    let nodeCount = 0;

    const visit = (root: Node): void => {
      const walker = (root.ownerDocument ?? document).createTreeWalker(
        root,
        NodeFilter.SHOW_TEXT,
        null,
      );
      for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
        const text = (n as Text).nodeValue;
        if (text === null) continue;
        if (text.includes(needle)) nodeCount += 1;
        if (!text.includes(needle)) continue;

        const hostIsEditable = findEditableHost(n) !== null;
        if (hostIsEditable && !alsoRedactInputFields) continue;

        // Mask every occurrence inside this text node. We rebuild the
        // string left-to-right with length-preserving masking so the
        // total length is identical to the original — required by
        // Property 14.
        const originalText = text;
        let rebuilt = '';
        let i = 0;
        let nodeMatched = false;
        while (i < originalText.length) {
          const idx = originalText.indexOf(needle, i);
          if (idx < 0) {
            rebuilt += originalText.slice(i);
            break;
          }
          rebuilt += originalText.slice(i, idx);
          rebuilt += maskString(needle, mask);
          i = idx + needle.length;
          nodeMatched = true;
        }
        if (nodeMatched) {
          (n as Text).nodeValue = rebuilt;
          undoStack.push({
            kind: 'text-node',
            node: n as Text,
            originalText,
            mask,
            localStart: 0,
            localEnd: originalText.length,
          });
          anyMatched = true;
        }
      }
      // Recurse into open shadow roots and same-origin iframes.
      if (
        root.nodeType === Node.ELEMENT_NODE ||
        root.nodeType === Node.DOCUMENT_NODE
      ) {
        const scope = root as ParentNode;
        const hosts = scope.querySelectorAll('*');
        for (const host of Array.from(hosts)) {
          const sh = (host as Element & { shadowRoot: ShadowRoot | null })
            .shadowRoot;
          if (sh !== null) visit(sh);
        }
        for (const iframe of Array.from(scope.querySelectorAll('iframe'))) {
          try {
            const doc = (iframe as HTMLIFrameElement).contentDocument;
            if (doc) visit(doc);
          } catch {
            /* cross-origin */
          }
        }

        // Also mask occurrences inside <input>/<textarea> values. The
        // TreeWalker above doesn't surface these because form-control
        // values aren't text nodes in the DOM. We only touch them when
        // the opt-in is on, consistent with Requirement 13.5.
        if (alsoRedactInputFields) {
          const fields = scope.querySelectorAll<
            HTMLInputElement | HTMLTextAreaElement
          >('input, textarea');
          for (const field of Array.from(fields)) {
            if (field.tagName === 'INPUT') {
              const t = (field.getAttribute('type') ?? 'text').toLowerCase();
              if (
                ![
                  'text',
                  'search',
                  'email',
                  'url',
                  'tel',
                  'password',
                  'date',
                ].includes(t)
              ) {
                continue;
              }
            }
            const val = field.value;
            if (!val || !val.includes(needle)) continue;
            const originalValue = val;
            let rebuilt = '';
            let i = 0;
            let fieldMatched = false;
            while (i < originalValue.length) {
              const idx = originalValue.indexOf(needle, i);
              if (idx < 0) {
                rebuilt += originalValue.slice(i);
                break;
              }
              rebuilt += originalValue.slice(i, idx);
              rebuilt += maskString(needle, mask);
              i = idx + needle.length;
              fieldMatched = true;
            }
            if (fieldMatched) {
              field.value = rebuilt;
              undoStack.push({
                kind: 'input-field',
                element: field,
                originalValue,
                mask,
                needle,
              });
              anyMatched = true;
            }
          }
        }
      }
    };

    visit(document);
    variantReport.push({ needle, matched: anyMatched, nodeCount });
    if (anyMatched) return true;
  }
  // Diagnostic: nothing matched. Report every variant we tried and how
  // many text nodes each variant appeared in. If `nodeCount > 0` for
  // some variant but no match happened, the needle IS on the page but
  // got rejected (most commonly: inside an editable host while
  // `alsoRedactInputFields` is off). If `nodeCount === 0` for all
  // variants, the needle doesn't exist in the DOM at all — likely a
  // whitespace / newline mismatch between what the extractor produced
  // and what the live text node actually holds.
  console.debug(
    '[PII redact live-fallback] no match for %o; variants tried:',
    rawNeedle.slice(0, 60),
    variantReport,
  );
  return false;
}

/**
 * Build a prioritized list of needle variants to try, most specific
 * first. Drops noisy prefixes WhatsApp attaches to @-mentions and
 * whitespace. Returns uniques in insertion order.
 */
function buildNeedleVariants(raw: string): string[] {
  const out: string[] = [];
  const add = (s: string): void => {
    const trimmed = s.trim();
    if (trimmed.length >= 2 && !out.includes(trimmed)) out.push(trimmed);
  };
  add(raw);
  // Strip a leading `@~` or `@` mention marker (WhatsApp).
  add(raw.replace(/^\s*@~?/, ''));
  // Collapse internal whitespace runs for chat platforms that inject
  // zero-width separators between tokens.
  add(raw.replace(/\s+/g, ' '));
  return out;
}

// ---------------------------------------------------------------------------
// RedactionEngine
// ---------------------------------------------------------------------------

export class RedactionEngine {
  /** Session-scoped undo stack. Cleared by `undo()`. */
  private undoStack: UndoEntry[] = [];

  /**
   * MutationObserver that re-applies redactions when the host page (e.g.
   * React in a WhatsApp / Slack / Gmail SPA) overwrites a masked node's
   * text. Started lazily on the first successful redaction and stopped
   * by `undo()`.
   */
  private reapplyObserver: MutationObserver | null = null;

  /** Guard against infinite observer loops caused by our own mutations. */
  private reapplying = false;

  /**
   * Redact every span whose category is enabled, using length-preserving
   * masking and respecting the `alsoRedactInputFields` opt-in.
   */
  redact(
    extracted: RedactionInput,
    findings: readonly RedactSpan[],
    opts: RedactionOptions,
  ): RedactionResult {
    const matched: RedactionMatch[] = [];

    for (const span of findings) {
      // Requirement 13.4 defense-in-depth: skip disabled categories.
      if (!opts.enabledCategories.has(span.pii_category)) continue;

      // Basic sanity: empty/inverted ranges are a no-op for the
      // offset-based path, but if the model gave us a matched_text we can
      // still try a live-DOM string search instead of giving up.
      if (span.end <= span.start) {
        if (
          typeof span.matched_text === 'string' &&
          span.matched_text.length > 0
        ) {
          const live = maskNeedleInLiveDOM(
            span.matched_text,
            opts.maskingCharacter,
            opts.alsoRedactInputFields,
            this.undoStack,
          );
          if (live) {
            matched.push({ span, matchedText: span.matched_text });
          }
        }
        continue;
      }

      // Resolve overlapping offset entries up front so we can detect a
      // missing-node fallback BEFORE we mutate anything.
      const overlapping = offsetsOverlapping(
        extracted.offsets,
        span.start,
        span.end,
      );
      if (overlapping.length === 0) {
        // Out-of-range offsets. If the model gave us matched_text, try
        // the live-DOM fallback before giving up (fixes WhatsApp / Slack
        // / Gmail cases where extractor offsets don't align with the
        // post-render DOM).
        const needle =
          span.matched_text ??
          extracted.text.slice(span.start, span.end);
        if (needle.length > 0) {
          const live = maskNeedleInLiveDOM(
            needle,
            opts.maskingCharacter,
            opts.alsoRedactInputFields,
            this.undoStack,
          );
          if (live) {
            matched.push({ span, matchedText: needle });
            continue;
          }
        }
        console.warn(
          'Redaction: missing node for range %d..%d (needle=%o) [cat=%s]',
          span.start,
          span.end,
          needle.slice(0, 60),
          span.pii_category,
        );
        continue;
      }

      const nodesForSpan: Array<{
        entry: TextOffset;
        node: Text;
        localStart: number;
        localEnd: number;
      }> = [];
      let missing = false;

      for (const entry of overlapping) {
        const node = extracted.nodes.get(entry.nodeId);
        if (node === undefined || node.nodeType !== Node.TEXT_NODE) {
          missing = true;
          break;
        }
        const textNode = node as Text;
        // Per-node slice of the global range.
        const localStart = Math.max(0, span.start - entry.start);
        const localEnd = Math.min(
          entry.end - entry.start,
          span.end - entry.start,
        );
        if (localEnd <= localStart) continue;
        nodesForSpan.push({ entry, node: textNode, localStart, localEnd });
      }

      if (missing || nodesForSpan.length === 0) {
        // Stored-offset path failed (React re-rendered between extract and
        // redact). Fall back to a live-DOM scan using `matched_text` if
        // we have it, or the extracted slice otherwise.
        const needle =
          span.matched_text ??
          extracted.text.slice(span.start, span.end);
        const live =
          needle.length > 0 &&
          maskNeedleInLiveDOM(
            needle,
            opts.maskingCharacter,
            opts.alsoRedactInputFields,
            this.undoStack,
          );
        if (live) {
          matched.push({ span, matchedText: needle });
        } else {
          console.warn(
            'Redaction: missing node for range %d..%d and no live DOM match for %o [cat=%s, missing=%s, nodes=%d]',
            span.start,
            span.end,
            needle.slice(0, 60),
            span.pii_category,
            missing,
            nodesForSpan.length,
          );
        }
        continue;
      }

      // Requirement 13.5: if the host is an Editable_Field and the opt-in
      // is off, skip. If on, route through the input-field path.
      // We consider the FIRST covered node's host as authoritative — a PII
      // span should not straddle an input boundary in practice.
      const firstNode = nodesForSpan[0];
      if (firstNode === undefined) continue;
      const host = findEditableHost(firstNode.node);
      const hostIsEditable = host !== null;

      if (hostIsEditable && !opts.alsoRedactInputFields) {
        console.debug(
          '[PII redact] skip: span lands in editable host and alsoRedactInputFields=false',
          { start: span.start, end: span.end, category: span.pii_category, host: host?.tagName },
        );
        continue;
      }

      // ---- Capture matched_text from pre-mutation DOM (Req 13.8) --------
      let matchedText = '';
      for (const n of nodesForSpan) {
        const nv = n.node.nodeValue ?? '';
        matchedText += nv.slice(n.localStart, n.localEnd);
      }

      // ---- Perform the mutation ----------------------------------------
      if (
        hostIsEditable &&
        host !== null &&
        (host.tagName === 'INPUT' || host.tagName === 'TEXTAREA')
      ) {
        // <input>/<textarea>: replace the matched slice of `.value`.
        // The offset map was built from the DOM's visible text, which does
        // NOT descend into form controls, so for these hosts we can't rely
        // on `nodesForSpan` covering the value. Fall back to capturing the
        // value and masking the portion equal to `matchedText` at the
        // first occurrence — correct when the span corresponds to a single
        // substring of the value, which is the expected case.
        const field = host as HTMLInputElement | HTMLTextAreaElement;
        const originalValue = field.value;
        // Prefer the pre-mutation capture above; if empty (edge case), fall
        // back to masking a same-length window equal to (end - start).
        const needle =
          matchedText.length > 0
            ? matchedText
            : extracted.text.slice(span.start, span.end);
        const idx = originalValue.indexOf(needle);
        if (idx < 0) {
          // Value has drifted since extraction; skip per Req 13.9.
          console.warn(
            'Redaction: missing node for range %d..%d',
            span.start,
            span.end,
          );
          continue;
        }
        const masked =
          originalValue.slice(0, idx) +
          maskString(needle, opts.maskingCharacter) +
          originalValue.slice(idx + needle.length);
        field.value = masked;
        this.undoStack.push({
          kind: 'input-field',
          element: field,
          originalValue,
          mask: opts.maskingCharacter,
          needle,
        });
      } else {
        // Standard text-node path (and contenteditable: treated the same,
        // since the offset map has the underlying text node). For each
        // covered node, overwrite the in-range slice of `nodeValue` with
        // the mask character, preserving length.
        for (const n of nodesForSpan) {
          const originalText = n.node.nodeValue ?? '';
          const before = originalText.slice(0, n.localStart);
          const middle = originalText.slice(n.localStart, n.localEnd);
          const after = originalText.slice(n.localEnd);
          const maskedMiddle = maskString(middle, opts.maskingCharacter);
          n.node.nodeValue = before + maskedMiddle + after;
          this.undoStack.push({
            kind: 'text-node',
            node: n.node,
            originalText,
            mask: opts.maskingCharacter,
            localStart: n.localStart,
            localEnd: n.localEnd,
          });
        }
      }

      matched.push({ span, matchedText });
    }

    // --- Duplicate-occurrence sweep --------------------------------------
    // A single credential can appear multiple times on the same page
    // (e.g. Section 7 of the demo page lists `wJalr...EY` once inside
    // a bullet item and again inside the `[default]` INI block). The
    // fine-tuned model usually emits ONE span per unique string rather
    // than one per occurrence. Without this sweep, the second copy
    // stays visible.
    //
    // For every span we just masked, walk the live DOM and mask any
    // remaining occurrence of the same text. `maskNeedleInLiveDOM`
    // already skips editable hosts when `alsoRedactInputFields` is
    // off and is length-preserving, so behavior stays consistent with
    // the stored-offset path.
    const seenNeedles = new Set<string>();
    for (const m of matched) {
      const needle = m.matchedText;
      if (needle.length < 2) continue;
      if (seenNeedles.has(needle)) continue;
      seenNeedles.add(needle);
      // `maskNeedleInLiveDOM` is idempotent — a second pass over an
      // already-masked node is a no-op because the masked string does
      // NOT contain the original needle anymore.
      maskNeedleInLiveDOM(
        needle,
        opts.maskingCharacter,
        opts.alsoRedactInputFields,
        this.undoStack,
      );
    }

    // If we masked anything, start (or keep running) the re-apply observer
    // so SPAs that re-render over our mutations don't silently revert the
    // redactions. This is guarded by `typeof MutationObserver` so the
    // engine still runs in jsdom-less test environments.
    if (matched.length > 0 && typeof MutationObserver !== 'undefined') {
      this.startReapplyObserver();
    }

    return { matched, redacted: matched.length };
  }

  /**
   * Start the MutationObserver that re-applies mask characters whenever
   * the host page's framework (React, Vue, etc.) overwrites a previously-
   * masked text node with its original value. Idempotent — safe to call
   * repeatedly; only one observer is ever active.
   */
  private startReapplyObserver(): void {
    if (this.reapplyObserver !== null) return;
    const observer = new MutationObserver((records) => {
      if (this.reapplying) return;
      if (this.undoStack.length === 0) return;
      this.reapplying = true;
      try {
        for (const record of records) {
          if (record.type !== 'characterData') continue;
          const target = record.target;
          if (target.nodeType !== Node.TEXT_NODE) continue;
          // Find every undo entry that points at this text node and has
          // lost its mask. Re-apply the length-preserving mask in-place.
          for (const entry of this.undoStack) {
            if (entry.kind !== 'text-node' || entry.node !== target) continue;
            const current = target.nodeValue ?? '';
            const masked = maskString(
              current.slice(entry.localStart, entry.localEnd),
              entry.mask,
            );
            // If the slice already looks fully masked, skip — the
            // re-render just touched an unrelated part of the node.
            if (
              current.slice(entry.localStart, entry.localEnd) ===
              masked
            ) {
              continue;
            }
            target.nodeValue =
              current.slice(0, entry.localStart) +
              masked +
              current.slice(entry.localEnd);
          }
        }
      } finally {
        this.reapplying = false;
      }
    });
    observer.observe(document.body, {
      characterData: true,
      subtree: true,
      childList: true,
    });
    this.reapplyObserver = observer;
  }

  private stopReapplyObserver(): void {
    if (this.reapplyObserver === null) return;
    this.reapplyObserver.disconnect();
    this.reapplyObserver = null;
  }

  /**
   * Pop every entry off the undo stack and restore the original DOM
   * content. Returns the number of entries restored.
   *
   * Pops in LIFO order so that multiple mutations to the same node
   * (unlikely but possible when a node hosts more than one span) unwind
   * in the opposite order they were applied.
   */
  undo(): number {
    // Stop re-applying before we restore — otherwise the observer would
    // immediately mask the restored text back to stars.
    this.stopReapplyObserver();
    let restored = 0;
    while (this.undoStack.length > 0) {
      const entry = this.undoStack.pop();
      if (entry === undefined) break;
      if (entry.kind === 'text-node') {
        entry.node.nodeValue = entry.originalText;
      } else {
        entry.element.value = entry.originalValue;
      }
      restored++;
    }
    return restored;
  }
}
