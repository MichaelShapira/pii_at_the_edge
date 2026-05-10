/**
 * Parquet (de)serialization for Finding records.
 *
 * Uses `hyparquet-writer` for writing and `hyparquet` for reading. Both are
 * pure-ES (no WASM fetch), which is important because Chrome MV3 service
 * workers under strict CSP cannot fetch external WASM binaries.
 *
 * Output shape (matches `design.md` -> "Finding record schema (Parquet)"):
 *
 * - Compression: SNAPPY (the default codec in hyparquet-writer).
 * - Row groups: always ONE per file. We enforce this by setting
 *   `rowGroupSize` to a value much larger than any batch the extension will
 *   ever produce; the library also defaults to `[1000, 100000]` which would
 *   otherwise split large batches.
 * - Schema: the 10 columns defined by `PARQUET_FIELDS`, all STRING (UTF8)
 *   except `confidence_score` which is DOUBLE (see `FINDING_PARQUET_TYPES`).
 *
 * IMPORTANT: both libraries are imported statically. MV3 service workers
 * forbid dynamic `import()` (per the HTML spec), so a previous lazy-load
 * approach crashed with "import() is disallowed on ServiceWorkerGlobalScope".
 * Vite handles the tree-shaking / chunking side of this at build time.
 *
 * @see Requirements 4.1, 4.2
 */

import { parquetWriteBuffer } from 'hyparquet-writer';
import { parquetReadObjects } from 'hyparquet';
import { PARQUET_FIELDS, type Finding, type ParquetField } from '@shared/finding';

/**
 * Parquet BasicType per column, matching the "Finding record schema
 * (Parquet)" table in design.md. All fields are STRING (UTF8) except
 * `confidence_score` which is DOUBLE.
 *
 * This is exported so tests and downstream tooling can verify the on-disk
 * schema without having to round-trip through the writer.
 */
export const FINDING_PARQUET_TYPES: Readonly<Record<ParquetField, 'STRING' | 'DOUBLE'>> = {
  finding_id: 'STRING',
  user_id: 'STRING',
  scan_timestamp: 'STRING',
  source_url: 'STRING',
  page_title: 'STRING',
  pii_category: 'STRING',
  matched_text: 'STRING',
  confidence_score: 'DOUBLE',
  operating_point: 'STRING',
  extension_version: 'STRING',
};

/**
 * A value guaranteed to exceed any realistic findings-batch size. Setting
 * `rowGroupSize` to this forces the writer to emit a SINGLE row group per
 * file (the on-disk format expected by the Athena/Glue schema described in
 * design.md).
 */
const SINGLE_ROW_GROUP_SIZE = Number.MAX_SAFE_INTEGER;

/**
 * Serialize a batch of Findings to a Parquet byte buffer.
 *
 * - Empty `findings` arrays produce a valid 0-row Parquet file (verified
 *   against hyparquet; `parquetReadObjects(writeFindings([]))` resolves to
 *   `[]`).
 * - Snappy compression is applied by default; no `compressors` override is
 *   needed because hyparquet-writer ships the snappy codec in-tree.
 *
 * @see Requirements 4.1, 4.2
 */
export async function writeFindings(findings: Finding[]): Promise<Uint8Array> {
  const columnData = PARQUET_FIELDS.map((name) => ({
    name,
    data: findings.map((f) => f[name]),
    type: FINDING_PARQUET_TYPES[name],
  }));

  const arrayBuffer = parquetWriteBuffer({
    columnData,
    rowGroupSize: SINGLE_ROW_GROUP_SIZE,
  });

  return new Uint8Array(arrayBuffer);
}

/**
 * Deserialize a Parquet byte buffer back into a list of Findings.
 *
 * Uses `parquetReadObjects` from hyparquet. The returned rows always omit
 * the content-script-only `node_ref` field (it is never serialized), so the
 * cast to `Finding[]` is safe for any buffer produced by `writeFindings`.
 *
 * - The `AsyncBuffer` adapter slices the underlying `Uint8Array` and returns
 *   an `ArrayBuffer` to match the `hyparquet` contract.
 *
 * @see Requirements 4.1, 4.2
 */
export async function readFindings(bytes: Uint8Array): Promise<Finding[]> {
  const file = {
    byteLength: bytes.byteLength,
    slice: (start: number, end?: number): ArrayBuffer => {
      const stop = end ?? bytes.byteLength;
      // `Uint8Array.prototype.slice` copies into a fresh buffer; return that
      // buffer so the consumer owns a standalone `ArrayBuffer`.
      return bytes.slice(start, stop).buffer as ArrayBuffer;
    },
  };

  const rows = await parquetReadObjects({ file });
  return rows as unknown as Finding[];
}
