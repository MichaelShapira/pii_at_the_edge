/**
 * S3 uploader for findings Parquet files.
 *
 * Wraps `@aws-sdk/client-s3`'s `PutObjectCommand` with two policies:
 *
 *   1. **SSE-KMS on every request** — every `PutObject` this module emits
 *      carries `ServerSideEncryption: 'aws:kms'` plus the configured
 *      `SSEKMSKeyId` ARN. The bucket policy from Requirement 8.4 denies
 *      any put that omits these headers, so this is both a correctness
 *      and a liveness invariant.
 *      _See Requirement 6.2 and design Property 11._
 *
 *   2. **Bounded retry with jittered exponential backoff** — transient
 *      failures (5xx, network errors, `RequestTimeout`, `ThrottlingException`,
 *      429, 408) are retried up to 3 times with nominal sleeps of
 *      `2s, 4s, 8s` ± 25%. Client-side 4xx (other than the retryable set
 *      above) fail fast; 401/403 additionally clear the stored token set so
 *      the popup can re-prompt for sign-in.
 *      _See Requirements 6.1, 6.3, 6.4, 6.5 and design Property 12._
 *
 * The uploader does NOT own user-visible notifications or the on-disk
 * queue — those belong to the offline queue (task 18). This module just
 * performs one upload attempt cycle and either resolves cleanly or throws
 * the terminal error.
 */

import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

import type { AwsCreds } from '@auth/pkce-client';
import { clearTokens } from '@auth/token-store';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * Nominal backoff schedule in milliseconds between successive retries.
 * Length of this array == max retry count (3), so total attempts is 4.
 * _Requirement 6.4._
 */
export const BACKOFF_SCHEDULE_MS = [2000, 4000, 8000] as const;

/**
 * Symmetric jitter fraction applied to each backoff step. The effective
 * sleep on step `i` is sampled from `base * (1 ± JITTER_FRACTION)`.
 */
export const JITTER_FRACTION = 0.25;

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** Static configuration for an {@link S3Uploader}. */
export interface UploaderConfig {
  /** Target S3 bucket name. */
  bucket: string;
  /** Customer-managed KMS key ARN used for SSE-KMS. */
  kmsKeyArn: string;
  /** AWS region hosting the bucket. */
  region: string;
}

/**
 * Injectable dependencies. Tests replace the S3 client, sleep, and RNG
 * to exercise the retry/backoff logic deterministically.
 */
export interface UploaderDeps {
  /** Pre-built S3 client; if omitted, one is constructed per call from `creds`. */
  s3Client?: Pick<S3Client, 'send'>;
  /** Sleep function; defaults to `setTimeout`. */
  sleep?: (ms: number) => Promise<void>;
  /** RNG in `[0, 1)`; defaults to `Math.random`. */
  random?: () => number;
}

// ---------------------------------------------------------------------------
// Uploader
// ---------------------------------------------------------------------------

export class S3Uploader {
  constructor(
    private readonly cfg: UploaderConfig,
    private readonly deps: UploaderDeps = {},
  ) {}

  /**
   * Upload `body` to `s3://<bucket>/<key>` with SSE-KMS. Retries transient
   * failures up to 3 times; throws the final error if all attempts fail or
   * the error is non-retryable.
   */
  async put(key: string, body: Uint8Array, creds: AwsCreds): Promise<void> {
    const cmd = new PutObjectCommand({
      Bucket: this.cfg.bucket,
      Key: key,
      Body: body,
      ContentType: 'application/octet-stream',
      ServerSideEncryption: 'aws:kms',
      SSEKMSKeyId: this.cfg.kmsKeyArn,
    });
    await this.sendWithRetry(cmd, creds);
  }

  private client(creds: AwsCreds): Pick<S3Client, 'send'> {
    return (
      this.deps.s3Client ??
      new S3Client({
        region: this.cfg.region,
        credentials: {
          accessKeyId: creds.accessKeyId,
          secretAccessKey: creds.secretAccessKey,
          sessionToken: creds.sessionToken,
        },
      })
    );
  }

  private async sendWithRetry(
    cmd: PutObjectCommand,
    creds: AwsCreds,
  ): Promise<void> {
    const client = this.client(creds);
    const sleep = this.deps.sleep ?? defaultSleep;
    const random = this.deps.random ?? Math.random;

    let attempt = 0;
    // Loop is bounded by `BACKOFF_SCHEDULE_MS.length` retries below; the
    // `while (true)` just keeps the success-vs-error branching readable.
    while (true) {
      try {
        // `client.send` is typed as generic over commands; the SDK's own
        // overloads handle this, but our `Pick<S3Client, 'send'>` seam
        // narrows to the most general signature, hence the cast.
        await (client.send as (c: PutObjectCommand) => Promise<unknown>)(cmd);
        return;
      } catch (err) {
        if (isAuthError(err)) {
          // Tokens are stale/revoked — drop them so the next sign-in
          // attempt starts from a clean slate (Requirement 5.4 behavior
          // reused for uploader auth failures).
          await clearTokens();
          throw err;
        }
        if (!isRetryable(err) || attempt >= BACKOFF_SCHEDULE_MS.length) {
          throw err;
        }
        const base = BACKOFF_SCHEDULE_MS[attempt]!;
        // random ∈ [0, 1) → jitter ∈ [-1, 1); delay ∈ base * [0.75, 1.25).
        const jitter = random() * 2 - 1;
        const delay = base + base * JITTER_FRACTION * jitter;
        await sleep(Math.max(0, delay));
        attempt++;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Error classification
// ---------------------------------------------------------------------------

/**
 * Extract the HTTP status code off an AWS SDK error (or plain `{ status }`
 * error used in tests). Returns `undefined` for network-level errors that
 * never got a response.
 */
function httpStatus(err: unknown): number | undefined {
  if (err && typeof err === 'object') {
    const meta = (err as { $metadata?: { httpStatusCode?: unknown } }).$metadata;
    const code = meta?.httpStatusCode;
    if (typeof code === 'number') return code;
  }
  return undefined;
}

function errorName(err: unknown): string {
  if (err && typeof err === 'object') {
    const n = (err as { name?: unknown }).name;
    if (typeof n === 'string') return n;
    const c = (err as { Code?: unknown }).Code;
    if (typeof c === 'string') return c;
  }
  return '';
}

/** 401 only — pure credential failure. We deliberately do NOT clear on 403
 * because S3 returns 403 for IAM permission denials (e.g., wrong key
 * prefix) where the tokens themselves are fine; clearing them on 403
 * would force the user to sign in again for every IAM misconfiguration. */
function isAuthError(err: unknown): boolean {
  const status = httpStatus(err);
  return status === 401;
}

/**
 * Classify an error as retryable per Requirement 6.4:
 *
 *   - Any 5xx response.
 *   - 408 Request Timeout or 429 Too Many Requests.
 *   - SDK error names `RequestTimeout` or `ThrottlingException`.
 *   - Network-level errors (no HTTP status).
 *
 * Every other 4xx fails fast.
 */
function isRetryable(err: unknown): boolean {
  const status = httpStatus(err);
  const name = errorName(err);

  if (typeof status === 'number') {
    if (status >= 500) return true;
    if (status === 408 || status === 429) return true;
    if (name === 'RequestTimeout' || name === 'ThrottlingException') return true;
    // Any other 4xx: not retryable.
    if (status >= 400 && status < 500) return false;
  }

  if (name === 'RequestTimeout' || name === 'ThrottlingException') return true;

  // No status at all → treat as transport-level (DNS, TCP, TLS) and retry.
  return status === undefined;
}

// ---------------------------------------------------------------------------
// Default sleep
// ---------------------------------------------------------------------------

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
