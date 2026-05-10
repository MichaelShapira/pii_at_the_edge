/**
 * Integration test — Scan happy path (Task 24.2).
 *
 * Exercises the full scan pipeline end-to-end without a real browser or S3:
 *
 *   trigger (simulated) → extract → chunk → privacy-filter (mocked) →
 *   findings → Parquet → partition path → S3 PutObject (mocked, SSE-KMS).
 *
 * We drive this in a Vitest `node` environment because `hyparquet-writer`
 * pulls in Node's Buffer/TypedArray realm and the AWS SDK needs globals
 * that jsdom does not provide for file bodies. To still have a DOM, we
 * instantiate a JSDOM window inside the test and install it on globalThis
 * *before* importing the extractor — so the extractor sees one consistent
 * realm for `document`, `Node`, `NodeFilter`, etc.
 *
 * Requirements validated: 1.1 (DOM extraction), 4.1 (Parquet serialization),
 * 4.3 (partition path), 6.1 (S3 PutObject), 6.2 (SSE-KMS).
 *
 * @vitest-environment node
 */

import { PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { beforeAll, describe, expect, test, vi } from 'vitest';

import type { AwsCreds } from '@auth/pkce-client';
import type { Finding } from '@shared/finding';

// ---------------------------------------------------------------------------
// JSDOM bootstrapping (run before importing the extractor)
// ---------------------------------------------------------------------------
//
// Importing `@content/dom/text-extractor` captures no DOM refs at load
// time, but it DOES call `document.createTreeWalker`/`NodeFilter` at
// runtime. We therefore install the JSDOM window on globalThis before any
// test-body code touches the extractor.

import { JSDOM } from 'jsdom';

let dom: JSDOM;

beforeAll(() => {
  dom = new JSDOM(
    `<!doctype html><html><body>
      <article>
        <h1>Contact card</h1>
        <p>John Doe emailed alice@example.com about the account.</p>
        <p>Phone: 555-0101.</p>
      </article>
    </body></html>`,
    { url: 'https://example.test/contact' },
  );
  // Install minimal DOM globals on globalThis so the extractor's
  // `document.createTreeWalker` works. We intentionally only copy the
  // symbols the extractor uses; blanket-copying everything would clobber
  // Node-native APIs we want to keep (URL, TextEncoder, fetch).
  (globalThis as unknown as { window: Window }).window = dom.window as unknown as Window;
  (globalThis as unknown as { document: Document }).document = dom.window.document;
  (globalThis as unknown as { Node: typeof Node }).Node = dom.window.Node;
  (globalThis as unknown as { NodeFilter: typeof NodeFilter }).NodeFilter =
    dom.window.NodeFilter;
  (globalThis as unknown as { HTMLElement: typeof HTMLElement }).HTMLElement =
    dom.window.HTMLElement;
  (globalThis as unknown as { Element: typeof Element }).Element =
    dom.window.Element;
  (globalThis as unknown as { Document: typeof Document }).Document =
    dom.window.Document;

  // jsdom has no layout, so offsetParent is always null and rects are
  // zero-sized. Neutralise both so the extractor's invisibility branch
  // does not reject every visible text node (same trick as the existing
  // extractor tests).
  Object.defineProperty(dom.window.HTMLElement.prototype, 'offsetParent', {
    configurable: true,
    get() {
      return dom.window.document.body;
    },
  });
  dom.window.HTMLElement.prototype.getBoundingClientRect = function (): DOMRect {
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

// Imports that reach into DOM globals are placed AFTER the beforeAll
// guard's body to document the order; Node hoists them, but the
// extractor's DOM calls are lazy (only at function-call time).
import { extractVisibleText } from '@content/dom/text-extractor';
import { chunkBySentences } from '@content/model/chunker';
import { writeFindings, readFindings } from '@upload/parquet-writer';
import { buildKey } from '@upload/partition-path';
import { S3Uploader, type UploaderConfig } from '@upload/s3-uploader';

// ---------------------------------------------------------------------------
// chrome.storage.local mock (s3-uploader imports token-store which reads it)
// ---------------------------------------------------------------------------

function installChromeStub(): void {
  const store = new Map<string, unknown>();
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        async get(key: string | string[]) {
          const ks = Array.isArray(key) ? key : [key];
          const out: Record<string, unknown> = {};
          for (const k of ks) if (store.has(k)) out[k] = store.get(k);
          return out;
        },
        async set(obj: Record<string, unknown>) {
          for (const [k, v] of Object.entries(obj)) store.set(k, v);
        },
        async remove(keys: string | string[]) {
          const ks = Array.isArray(keys) ? keys : [keys];
          for (const k of ks) store.delete(k);
        },
      },
    },
    runtime: { id: 'test-extension-id' },
  });
}

// ---------------------------------------------------------------------------
// Fake S3 client (captures PutObjectCommand)
// ---------------------------------------------------------------------------

class FakeS3Client {
  public readonly sent: PutObjectCommand[] = [];
  async send(cmd: PutObjectCommand): Promise<unknown> {
    this.sent.push(cmd);
    return {};
  }
}

// ---------------------------------------------------------------------------
// Synthetic privacy-filter: pattern-match on the extracted text
// ---------------------------------------------------------------------------
//
// We do NOT import the real @huggingface/transformers-backed
// PrivacyFilter here — loading WebGPU/WASM in node is neither desirable
// nor necessary. The pipeline's CONTRACT is "given text, return spans
// with category/score/range", and we stub that directly.

interface SyntheticSpan {
  pii_category: Finding['pii_category'];
  matched_text: string;
  confidence_score: number;
  start: number;
  end: number;
}

function syntheticPrivacyFilter(text: string): SyntheticSpan[] {
  const spans: SyntheticSpan[] = [];
  const patterns: Array<{
    re: RegExp;
    category: Finding['pii_category'];
    score: number;
  }> = [
    { re: /[\w.+-]+@[\w-]+\.[\w.-]+/g, category: 'private_email', score: 0.97 },
    { re: /\b\d{3}-\d{4}\b/g, category: 'private_phone', score: 0.91 },
    { re: /\bJohn Doe\b/g, category: 'private_person', score: 0.88 },
  ];
  for (const { re, category, score } of patterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      spans.push({
        pii_category: category,
        matched_text: m[0],
        confidence_score: score,
        start: m.index,
        end: m.index + m[0].length,
      });
    }
  }
  spans.sort((a, b) => a.start - b.start);
  return spans;
}

// ---------------------------------------------------------------------------
// Test
// ---------------------------------------------------------------------------

const uploaderCfg: UploaderConfig = {
  bucket: 'findings-bucket',
  kmsKeyArn:
    'arn:aws:kms:us-east-1:123456789012:key/abcd1234-ab12-cd34-ef56-abcdef123456',
  region: 'us-east-1',
};

const creds: AwsCreds = {
  accessKeyId: 'AKIA_TEST',
  secretAccessKey: 'secret',
  sessionToken: 'session',
  expiration: new Date(Date.now() + 3_600_000),
  identityId: 'us-east-1:test-identity-id',
};

const USER_ID = 'test-sub-123';
const SCAN_TS = '2025-02-14T10:30:00Z';

describe('Integration: scan happy path (Task 24.2)', () => {
  test('extract → chunk → classify → Parquet → partition → S3 PutObject w/ SSE-KMS', async () => {
    installChromeStub();

    // --- 1. DOM extraction (Req 1.1) ------------------------------------
    const extracted = extractVisibleText(dom.window.document);
    expect(extracted.text).toContain('John Doe');
    expect(extracted.text).toContain('alice@example.com');
    expect(extracted.text).toContain('555-0101');

    // --- 2. Chunking (well under 128k tokens, so one chunk) -------------
    const chunks = chunkBySentences(extracted.text);
    expect(chunks.length).toBeGreaterThanOrEqual(1);
    // Partition invariant: concatenation equals input.
    expect(chunks.map((c) => c.text).join('')).toBe(extracted.text);

    // --- 3. Synthetic privacy filter ------------------------------------
    const spans: SyntheticSpan[] = [];
    for (const chunk of chunks) {
      for (const span of syntheticPrivacyFilter(chunk.text)) {
        // Translate chunk-local offsets to global offsets (per design).
        spans.push({
          ...span,
          start: span.start + chunk.start,
          end: span.end + chunk.start,
        });
      }
    }
    expect(spans.length).toBeGreaterThanOrEqual(3);
    const categories = new Set(spans.map((s) => s.pii_category));
    expect(categories.has('private_email')).toBe(true);
    expect(categories.has('private_phone')).toBe(true);
    expect(categories.has('private_person')).toBe(true);

    // --- 4. Decorate into full Findings ---------------------------------
    const findings: Finding[] = spans.map((s, i) => ({
      finding_id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
      user_id: USER_ID,
      scan_timestamp: SCAN_TS,
      source_url: 'https://example.test/contact',
      page_title: 'Contact card',
      pii_category: s.pii_category,
      matched_text: s.matched_text,
      confidence_score: s.confidence_score,
      operating_point: 'balanced',
      extension_version: '0.1.0',
    }));

    // --- 5. Parquet round-trip (Req 4.1) --------------------------------
    const bytes = await writeFindings(findings);
    expect(bytes.byteLength).toBeGreaterThan(0);
    const roundTripped = await readFindings(bytes);
    expect(roundTripped).toEqual(findings);

    // --- 6. Partition path (Req 4.3) ------------------------------------
    const key = buildKey({ scan_timestamp: SCAN_TS });
    expect(key).toMatch(
      /^findings\/year=2025\/month=02\/day=14\/\d+_[0-9a-f-]+\.parquet$/,
    );

    // --- 7. S3 upload with SSE-KMS (Req 6.1, 6.2) -----------------------
    const fake = new FakeS3Client();
    const uploader = new S3Uploader(uploaderCfg, {
      s3Client: fake as unknown as S3Client,
    });
    await uploader.put(key, bytes, creds);

    expect(fake.sent).toHaveLength(1);
    const input = fake.sent[0]!.input;
    expect(input.Bucket).toBe('findings-bucket');
    expect(input.Key).toBe(key);
    expect(input.ServerSideEncryption).toBe('aws:kms');
    expect(input.SSEKMSKeyId).toBe(uploaderCfg.kmsKeyArn);
    expect(input.Body).toBe(bytes);
  });
});
