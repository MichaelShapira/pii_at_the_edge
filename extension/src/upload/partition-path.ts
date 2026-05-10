/**
 * S3 partition-path builder.
 *
 * Produces the full S3 object key for a `Finding`, matching the Hive-style
 * layout documented in `design.md`:
 *
 *     findings/year=YYYY/month=MM/day=DD/<epochMs>_<uuid>.parquet
 *
 * Partitioned by date only. `user_id` is a column inside the Parquet file
 * and is NOT part of the S3 key — this keeps the IAM policy simple
 * (no per-user prefix) and the partition projection straightforward.
 *
 * @see Requirements 4.3
 */

import type { Finding } from '@shared/finding';
import { newFileName } from './file-name';

export function buildKey(
  finding: Pick<Finding, 'scan_timestamp'>,
): string {
  const date = new Date(finding.scan_timestamp);
  if (Number.isNaN(date.getTime())) {
    throw new RangeError(
      `buildKey: invalid scan_timestamp: ${finding.scan_timestamp}`,
    );
  }
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  const fileName = newFileName(date.getTime());
  return `findings/year=${year}/month=${month}/day=${day}/${fileName}`;
}
