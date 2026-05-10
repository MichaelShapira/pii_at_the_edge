/**
 * Parquet file-name generator.
 *
 * Produces the leaf name for a Parquet findings file, matching the pattern
 * documented in `design.md` under "S3 partition layout":
 *
 *     <scan_timestamp_epoch_ms>_<uuid4>.parquet
 *
 * The epoch-ms prefix lets Athena / S3 list the most recent files first by
 * lexicographic order (within a single day partition), and the UUID suffix
 * guarantees uniqueness even when multiple findings batches are produced in
 * the same millisecond.
 *
 * `crypto.randomUUID()` is available on `globalThis.crypto` in MV3 service
 * workers and in Node 20+, so this function is safe to call from both the
 * extension runtime and the Vitest test environment without polyfills.
 *
 * @see Requirements 4.4 (design: Property 8 — file names unique under concurrency)
 */
export function newFileName(ts: number = Date.now()): string {
  const uuid = globalThis.crypto.randomUUID();
  return `${ts}_${uuid}.parquet`;
}
