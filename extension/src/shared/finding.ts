/**
 * Core `Finding` record shape plus the enumerations it depends on.
 *
 * This module is the single source of truth for the Parquet column set and
 * the categorical strings used throughout the extension (popup, options,
 * content script, service worker, upload pipeline, and CDK/Athena schema).
 *
 * Keep this file type-only (no runtime side effects beyond the exported
 * readonly tuples) so it can be imported from every context, including MV3
 * service workers.
 */

/**
 * All PII categories the model emits and that the extension surfaces in
 * the UI. The order of this tuple is also the order shown in the popup
 * / options Settings_Panel.
 *
 * `aws_credentials` is only emitted by the fine-tuned model; the base
 * `openai/privacy-filter` model does not produce it. The category stays
 * enabled by default so switching to the fine-tuned model "just works".
 *
 * @see Requirements 2.1
 */
export const PII_CATEGORIES = [
  'account_number',
  'private_address',
  'private_email',
  'private_person',
  'private_phone',
  'private_url',
  'private_date',
  'secret',
  'aws_credentials',
] as const;

/** Union of the 8 supported PII category strings. */
export type PiiCategory = (typeof PII_CATEGORIES)[number];

/**
 * Operating_Point presets that control the Viterbi decoder bias. See
 * `design.md` -> "Operating_Point → Viterbi bias" for the exact bias values.
 *
 * @see Requirements 3.3, 14.9
 */
export const OPERATING_POINTS = [
  'high_precision',
  'balanced',
  'high_recall',
] as const;

/** Union of the 3 supported Operating_Point strings. */
export type OperatingPoint = (typeof OPERATING_POINTS)[number];

/**
 * Ordered list of Parquet column names, matching the "Finding record schema
 * (Parquet)" table in `design.md`. This tuple drives both Parquet
 * serialization and the round-trip property tests defined in Property 6.
 *
 * The order here MUST match the Glue/Athena table column order so the
 * columnar round-trip is well-defined.
 *
 * @see Requirements 4.2
 */
export const PARQUET_FIELDS = [
  'finding_id',
  'user_id',
  'scan_timestamp',
  'source_url',
  'page_title',
  'pii_category',
  'matched_text',
  'confidence_score',
  'operating_point',
  'extension_version',
] as const;

/** Union of the 10 Parquet column names. */
export type ParquetField = (typeof PARQUET_FIELDS)[number];

/**
 * A single PII detection emitted by the scan pipeline.
 *
 * The first 10 fields are persisted to Parquet in the order given by
 * `PARQUET_FIELDS`. `node_ref` is content-script-only scratch data used by
 * the Redaction engine to locate the originating DOM node; it is stripped
 * before serialization.
 *
 * @see Requirements 4.2
 */
export interface Finding {
  /** UUIDv4 generated when the finding is emitted. */
  finding_id: string;
  /** Cognito `sub` of the authenticated user. */
  user_id: string;
  /** ISO 8601 UTC timestamp, e.g. `2025-02-14T10:30:00Z`. */
  scan_timestamp: string;
  /** Full URL of the scanned tab. */
  source_url: string;
  /** `document.title` at scan time. */
  page_title: string;
  /** One of the 8 supported PII categories. */
  pii_category: PiiCategory;
  /** Unmasked original span text (captured pre-redaction). */
  matched_text: string;
  /** Model confidence in `[0, 1]`. */
  confidence_score: number;
  /** Operating_Point preset active when the scan ran. */
  operating_point: OperatingPoint;
  /** Extension SemVer from `manifest.json`. */
  extension_version: string;
  /**
   * Optional pointer back to the originating DOM text node. Content-script
   * only; MUST NOT be persisted to Parquet or uploaded to S3.
   */
  node_ref?: { nodeId: number; start: number; end: number };
}
