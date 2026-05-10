/**
 * Property-based tests for the S3 uploader.
 *
 * Covers the two invariants from the design:
 *
 *   - **Property 11** — every `PutObjectCommand` the uploader emits carries
 *     `ServerSideEncryption: 'aws:kms'` and a non-empty `SSEKMSKeyId`.
 *     _Validates Requirement 6.2._
 *
 *   - **Property 12** — retries are bounded at 3 (4 total attempts) and the
 *     cumulative sleep between attempts approximates `2s + 4s + 8s`
 *     within a ±25% jitter tolerance.
 *     _Validates Requirements 6.4, 6.5._
 *
 * The S3 client, sleep, and RNG are all injected through {@link UploaderDeps}
 * so the tests never touch the network or real timers.
 */

import { PutObjectCommand } from '@aws-sdk/client-s3';
import fc from 'fast-check';
import { beforeEach, describe, expect, test, vi } from 'vitest';

import type { AwsCreds } from '@auth/pkce-client';
import {
  BACKOFF_SCHEDULE_MS,
  JITTER_FRACTION,
  S3Uploader,
  type UploaderConfig,
} from './s3-uploader';

// ---------------------------------------------------------------------------
// Minimal chrome.storage.local stub
// ---------------------------------------------------------------------------
// `clearTokens` (called by the uploader on 401/403) touches
// `chrome.storage.local.remove`. None of the properties below exercise the
// auth-error path, but the import chain loads `token-store.ts` which reads
// the `chrome` global at call time. A no-op stub keeps that path inert.

beforeEach(() => {
  vi.unstubAllGlobals();
  const store = new Map<string, unknown>();
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        async get(key: string | string[]) {
          const keys = Array.isArray(key) ? key : [key];
          const out: Record<string, unknown> = {};
          for (const k of keys) if (store.has(k)) out[k] = store.get(k);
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
});

// ---------------------------------------------------------------------------
// Fake S3 client
// ---------------------------------------------------------------------------

interface FakeResponse {
  ok: boolean;
  error?: unknown;
}

/**
 * Captures every `PutObjectCommand` and plays back a scripted sequence of
 * responses. Extra calls beyond the script default to success — that way
 * Property 11 (which expects exactly one send) doesn't need to pre-seed a
 * response per iteration.
 */
class FakeS3Client {
  public readonly sent: PutObjectCommand[] = [];

  constructor(private readonly script: FakeResponse[] = []) {}

  async send(cmd: PutObjectCommand): Promise<unknown> {
    this.sent.push(cmd);
    const r = this.script.shift();
    if (!r || r.ok) return {};
    throw r.error;
  }
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const baseCfg: UploaderConfig = {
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

/** Arbitrary non-empty KMS key ARN-ish string. */
const kmsKeyArnArb = fc.string({ minLength: 1, maxLength: 256 });

/** Arbitrary object key. S3 keys are UTF-8 up to 1024 bytes; keep it bounded. */
const keyArb = fc.string({ minLength: 1, maxLength: 256 });

/** Arbitrary Parquet-like payload. */
const bodyArb = fc
  .uint8Array({ minLength: 0, maxLength: 1024 })
  .map((a) => new Uint8Array(a));

// ---------------------------------------------------------------------------
// Property 11: Every upload uses SSE-KMS
// ---------------------------------------------------------------------------

describe('Property 11: every upload uses SSE-KMS (Requirement 6.2)', () => {
  test('PutObjectCommand carries ServerSideEncryption=aws:kms and non-empty SSEKMSKeyId', async () => {
    await fc.assert(
      fc.asyncProperty(
        keyArb,
        bodyArb,
        kmsKeyArnArb,
        async (key, body, kmsKeyArn) => {
          const fake = new FakeS3Client();
          const uploader = new S3Uploader(
            { ...baseCfg, kmsKeyArn },
            { s3Client: fake as unknown as import('@aws-sdk/client-s3').S3Client },
          );

          await uploader.put(key, body, creds);

          expect(fake.sent).toHaveLength(1);
          const input = fake.sent[0]!.input;
          expect(input.ServerSideEncryption).toBe('aws:kms');
          expect(input.SSEKMSKeyId).toBe(kmsKeyArn);
          expect(typeof input.SSEKMSKeyId).toBe('string');
          expect((input.SSEKMSKeyId ?? '').length).toBeGreaterThan(0);
          expect(input.Bucket).toBe(baseCfg.bucket);
          expect(input.Key).toBe(key);
        },
      ),
      { numRuns: 100 },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 12: Bounded retries and cumulative backoff
// ---------------------------------------------------------------------------

describe('Property 12: retry converges with bounded attempts (Requirements 6.4, 6.5)', () => {
  /**
   * Generator for arbitrary *transient* errors. Covers the full set the
   * uploader classifies as retryable:
   *
   *   - 5xx with an SDK-style `$metadata`.
   *   - 408 / 429 HTTP status.
   *   - `RequestTimeout` / `ThrottlingException` SDK error names.
   *   - Network-level errors with no HTTP status at all.
   */
  const transientErrorArb: fc.Arbitrary<unknown> = fc.oneof(
    fc
      .integer({ min: 500, max: 599 })
      .map((s) => ({ name: 'InternalError', $metadata: { httpStatusCode: s } })),
    fc.constant({ name: 'RequestTimeout', $metadata: { httpStatusCode: 408 } }),
    fc.constant({
      name: 'ThrottlingException',
      $metadata: { httpStatusCode: 429 },
    }),
    fc.constant({ name: 'RequestTimeout' }),
    fc.constant({ name: 'ThrottlingException' }),
    fc.constant(new TypeError('network unreachable')),
  );

  test('≤ 4 total attempts and cumulative sleep within jitter tolerance', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(transientErrorArb, { minLength: 4, maxLength: 4 }),
        // `fc.double` in `[0, 1)` feeds the jitter RNG deterministically.
        fc.array(
          fc.double({ min: 0, max: 0.9999999, noNaN: true }),
          { minLength: 3, maxLength: 3 },
        ),
        async (errors, rands) => {
          const sleeps: number[] = [];
          const fake = new FakeS3Client(
            errors.map((e) => ({ ok: false, error: e })),
          );
          const uploader = new S3Uploader(baseCfg, {
            s3Client: fake as unknown as import('@aws-sdk/client-s3').S3Client,
            sleep: async (ms) => {
              sleeps.push(ms);
            },
            random: (() => {
              let i = 0;
              return () => rands[i++ % rands.length]!;
            })(),
          });

          await expect(uploader.put('k', new Uint8Array(), creds)).rejects.toBeDefined();

          // Bounded attempts: 1 initial + up to 3 retries.
          expect(fake.sent.length).toBeLessThanOrEqual(4);
          expect(fake.sent.length).toBe(4); // all 4 errors are retryable

          // Exactly 3 sleeps between 4 attempts.
          expect(sleeps).toHaveLength(BACKOFF_SCHEDULE_MS.length);

          // Per-step bounds: each sleep ∈ base * [1 - JITTER, 1 + JITTER).
          for (let i = 0; i < sleeps.length; i++) {
            const base = BACKOFF_SCHEDULE_MS[i]!;
            const lo = base * (1 - JITTER_FRACTION);
            const hi = base * (1 + JITTER_FRACTION);
            expect(sleeps[i]!).toBeGreaterThanOrEqual(lo);
            expect(sleeps[i]!).toBeLessThanOrEqual(hi);
          }

          // Cumulative bound: 14s ± 25% → [10.5s, 17.5s].
          const nominal = BACKOFF_SCHEDULE_MS.reduce((a, b) => a + b, 0);
          const total = sleeps.reduce((a, b) => a + b, 0);
          expect(total).toBeGreaterThanOrEqual(nominal * (1 - JITTER_FRACTION));
          expect(total).toBeLessThanOrEqual(nominal * (1 + JITTER_FRACTION));
        },
      ),
      { numRuns: 100 },
    );
  });

  test('success after retries stops the loop (no extra sleeps)', async () => {
    // Complementary to the property above: confirm that when an attempt
    // finally succeeds, the uploader neither sleeps nor sends again.
    const sleeps: number[] = [];
    const fake = new FakeS3Client([
      { ok: false, error: { $metadata: { httpStatusCode: 503 } } },
      { ok: false, error: { $metadata: { httpStatusCode: 503 } } },
      { ok: true },
    ]);
    const uploader = new S3Uploader(baseCfg, {
      s3Client: fake as unknown as import('@aws-sdk/client-s3').S3Client,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      random: () => 0.5, // zero jitter → exact schedule
    });

    await uploader.put('k', new Uint8Array(), creds);

    expect(fake.sent).toHaveLength(3);
    expect(sleeps).toEqual([BACKOFF_SCHEDULE_MS[0], BACKOFF_SCHEDULE_MS[1]]);
  });

  test('non-retryable 4xx fails fast with no sleeps', async () => {
    const sleeps: number[] = [];
    const fake = new FakeS3Client([
      { ok: false, error: { name: 'NoSuchBucket', $metadata: { httpStatusCode: 404 } } },
    ]);
    const uploader = new S3Uploader(baseCfg, {
      s3Client: fake as unknown as import('@aws-sdk/client-s3').S3Client,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    await expect(uploader.put('k', new Uint8Array(), creds)).rejects.toBeDefined();
    expect(fake.sent).toHaveLength(1);
    expect(sleeps).toHaveLength(0);
  });

  test('401 clears tokens and fails fast', async () => {
    const removed: unknown[] = [];
    vi.stubGlobal('chrome', {
      storage: {
        local: {
          async get() {
            return {};
          },
          async set() {},
          async remove(keys: string | string[]) {
            removed.push(keys);
          },
        },
      },
      runtime: { id: 'test-extension-id' },
    });

    const fake = new FakeS3Client([
      { ok: false, error: { $metadata: { httpStatusCode: 401 } } },
    ]);
    const uploader = new S3Uploader(baseCfg, {
      s3Client: fake as unknown as import('@aws-sdk/client-s3').S3Client,
      sleep: async () => {},
    });

    await expect(uploader.put('k', new Uint8Array(), creds)).rejects.toBeDefined();
    expect(fake.sent).toHaveLength(1);
    expect(removed.length).toBeGreaterThan(0);
  });
});
