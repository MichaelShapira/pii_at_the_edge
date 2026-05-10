/**
 * DOM text extractor.
 *
 * Walks the document with a TreeWalker (NodeFilter.SHOW_TEXT) and produces the
 * concatenation of visible text, plus an offset table mapping every character
 * index in the concatenated buffer back to its originating DOM text node.
 *
 * Skipped nodes:
 *   - any text node whose ancestor chain includes <script>, <style>, <noscript>,
 *     [hidden], or [aria-hidden="true"]
 *   - any text node whose nearest element ancestor is invisible (offsetParent
 *     null AND zero bounding-rect area)
 *   - empty text nodes (nodeValue === '')
 *
 * Recursion:
 *   - same-origin <iframe>s are traversed via iframe.contentDocument
 *   - cross-origin iframes (contentDocument access throws or returns null) are
 *     silently skipped
 *   - open Shadow DOM roots are traversed via element.shadowRoot (closed
 *     shadow roots remain inaccessible by spec)
 *
 * Implements Requirement 1.1 (design: "DOM text extraction").
 */

export interface TextOffset {
  /** Stable id allocated per-extraction; looks up the originating node in `nodes`. */
  nodeId: number;
  /** Global character offset (inclusive) into the concatenated `text` buffer. */
  start: number;
  /** Global character offset (exclusive) into the concatenated `text` buffer. */
  end: number;
}

export interface ExtractedText {
  /** Concatenated visible-text content in document order. */
  text: string;
  /** Partitions `[0, text.length)` exactly: consecutive, no gaps, no overlaps. */
  offsets: TextOffset[];
  /** Maps each `TextOffset.nodeId` to the originating DOM text node. */
  nodes: Map<number, Node>;
}

const SKIPPED_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT']);

function isSkippedAncestor(el: Element | null): boolean {
  for (let cur: Element | null = el; cur !== null; cur = cur.parentElement) {
    if (SKIPPED_TAGS.has(cur.tagName)) return true;
    if (cur.hasAttribute('hidden')) return true;
    if (cur.getAttribute('aria-hidden') === 'true') return true;
  }
  return false;
}

function isInvisible(el: Element | null): boolean {
  if (el === null) return false;
  // HTMLElement exposes offsetParent; non-HTML elements (e.g. SVG) do not, so
  // treat them as visible by default and let the ancestor chain decide.
  const asHtml = el as Partial<HTMLElement>;
  if (!('offsetParent' in asHtml)) return false;
  if (asHtml.offsetParent !== null) return false;
  if (typeof el.getBoundingClientRect !== 'function') return false;
  const rect = el.getBoundingClientRect();
  return rect.width === 0 && rect.height === 0;
}

/**
 * Tries to read `iframe.contentDocument`. Cross-origin iframes throw a
 * `SecurityError` on access in some browsers and return `null` in others;
 * either way, we want to skip.
 */
function safeContentDocument(iframe: HTMLIFrameElement): Document | null {
  try {
    return iframe.contentDocument ?? null;
  } catch {
    return null;
  }
}

/**
 * Extract visible text from a document (or subtree root).
 *
 * @param root Defaults to the current `document`. When a subtree element is
 *             passed, only that subtree is walked; iframes inside it are still
 *             recursed into.
 */
export function extractVisibleText(root?: Document | Element): ExtractedText {
  const actualRoot: Document | Element = root ?? document;
  const nextNodeId = { value: 0 };
  return extractInternal(actualRoot, nextNodeId);
}

function extractInternal(
  root: Document | Element,
  nextNodeId: { value: number },
): ExtractedText {
  const ownerDoc: Document = root instanceof Document ? root : root.ownerDocument;
  const walkRoot: Node = root instanceof Document ? root.documentElement ?? root : root;

  const text: string[] = [];
  const offsets: TextOffset[] = [];
  const nodes: Map<number, Node> = new Map();
  let cursor = 0;

  // The TreeWalker's filter is applied to text nodes only (SHOW_TEXT). We
  // reject based on the text node's parent chain.
  const walker = ownerDoc.createTreeWalker(walkRoot, NodeFilter.SHOW_TEXT, {
    acceptNode(node: Node): number {
      const parent = (node as Text).parentElement;
      if (parent === null) return NodeFilter.FILTER_REJECT;
      if (isSkippedAncestor(parent)) return NodeFilter.FILTER_REJECT;
      if (isInvisible(parent)) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const value = (node as Text).nodeValue;
    if (value === null || value === '') continue;
    const nodeId = nextNodeId.value++;
    const start = cursor;
    const end = cursor + value.length;
    text.push(value);
    offsets.push({ nodeId, start, end });
    nodes.set(nodeId, node);
    cursor = end;
  }

  // Pass 2: also harvest the current value of text-like <input>,
  // <textarea>, and contenteditable elements. TreeWalker doesn't descend
  // into form-control values (they aren't in the node tree), so without
  // this pass the model never sees what the user typed and can't emit
  // findings for it — leaving those fields un-redacted even when the
  // redaction engine is willing to touch inputs.
  //
  // We emit the values with offsets that point at the element itself via
  // the synthetic `nodes` map. The redaction engine's stored-offset path
  // will reject these (the node is an Element, not a Text) and fall
  // through to its live-DOM string-search fallback, which does know how
  // to mask input values when `alsoRedactInputFields === true`.
  const elementScope: ParentNode =
    root instanceof Document ? root : root;
  const inputs = elementScope.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
    'input, textarea',
  );
  for (const el of Array.from(inputs)) {
    // Skip non-text inputs (checkbox, radio, button, submit, file, etc.)
    // and invisible fields.
    if (el.tagName === 'INPUT') {
      const t = (el.getAttribute('type') ?? 'text').toLowerCase();
      if (!['text', 'search', 'email', 'url', 'tel', 'password', 'date'].includes(t)) {
        continue;
      }
    }
    if (isSkippedAncestor(el) || isInvisible(el)) continue;
    const val = el.value;
    if (!val) continue;
    const nodeId = nextNodeId.value++;
    const start = cursor;
    const end = cursor + val.length;
    text.push(val);
    offsets.push({ nodeId, start, end });
    nodes.set(nodeId, el);
    cursor = end;
    // Separator so adjacent field values don't glue into pseudo-spans.
    text.push('\n');
    cursor += 1;
  }
  // Same pass for contenteditable elements. We pull their textContent
  // because their text nodes are already in the TreeWalker output, but a
  // re-emit ensures anything the TreeWalker's visibility filter rejected
  // (e.g., offset-parent-null elements inside a positioned container) is
  // still classified.
  const editables = elementScope.querySelectorAll<HTMLElement>(
    '[contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]',
  );
  for (const el of Array.from(editables)) {
    if (isSkippedAncestor(el) || isInvisible(el)) continue;
    const val = el.textContent ?? '';
    if (!val) continue;
    const nodeId = nextNodeId.value++;
    const start = cursor;
    const end = cursor + val.length;
    text.push(val);
    offsets.push({ nodeId, start, end });
    nodes.set(nodeId, el);
    cursor = end;
    text.push('\n');
    cursor += 1;
  }

  // Recurse into same-origin iframes found inside the walked subtree.
  const iframeScope: ParentNode =
    root instanceof Document ? root : root;
  const iframes = iframeScope.querySelectorAll('iframe');
  for (const iframe of Array.from(iframes)) {
    const childDoc = safeContentDocument(iframe);
    if (childDoc === null) continue;
    const child = extractInternal(childDoc, nextNodeId);
    if (child.offsets.length === 0) continue;
    const shift = cursor;
    text.push(child.text);
    for (const o of child.offsets) {
      offsets.push({ nodeId: o.nodeId, start: o.start + shift, end: o.end + shift });
    }
    for (const [id, n] of child.nodes) {
      nodes.set(id, n);
    }
    cursor += child.text.length;
  }

  // Recurse into open Shadow DOM roots inside the walked subtree. Closed
  // shadow roots return `null` for `.shadowRoot` and are silently skipped.
  // React component libraries (WhatsApp Web, Google Chat, etc.) use shadow
  // roots heavily; without this traversal their text is invisible to the
  // scanner and redaction has nothing to mask.
  const shadowHosts = iframeScope.querySelectorAll('*');
  for (const host of Array.from(shadowHosts)) {
    const shadow = (host as Element & { shadowRoot: ShadowRoot | null })
      .shadowRoot;
    if (shadow === null) continue;
    // Walk each top-level element child of the shadow root as a subtree.
    for (const child of Array.from(shadow.children)) {
      const extracted = extractInternal(child, nextNodeId);
      if (extracted.offsets.length === 0) continue;
      const shift = cursor;
      text.push(extracted.text);
      for (const o of extracted.offsets) {
        offsets.push({
          nodeId: o.nodeId,
          start: o.start + shift,
          end: o.end + shift,
        });
      }
      for (const [id, n] of extracted.nodes) {
        nodes.set(id, n);
      }
      cursor += extracted.text.length;
    }
  }

  return { text: text.join(''), offsets, nodes };
}

/**
 * Resolve a global character position back to its originating text node and
 * the local offset within that node.
 *
 * Uses binary search over the offsets partition (which is sorted by `start`).
 *
 * @returns `{ node, localOffset }` when `pos ∈ [offset.start, offset.end)`
 *          for some offset, else `null`.
 */
export function getOwningNode(
  offsets: TextOffset[],
  nodes: Map<number, Node>,
  pos: number,
): { node: Node; localOffset: number } | null {
  if (offsets.length === 0) return null;
  let lo = 0;
  let hi = offsets.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const entry = offsets[mid];
    if (entry === undefined) return null;
    if (pos < entry.start) {
      hi = mid - 1;
    } else if (pos >= entry.end) {
      lo = mid + 1;
    } else {
      const node = nodes.get(entry.nodeId);
      if (node === undefined) return null;
      return { node, localOffset: pos - entry.start };
    }
  }
  return null;
}
