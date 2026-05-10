/**
 * Operating_Point → Viterbi bias lookup.
 *
 * The Privacy_Filter model emits per-token scores that are decoded into spans
 * by a Viterbi pass. The selected Operating_Point preset shifts every
 * non-`O` tag score by a documented additive bias, skewing the decoder
 * toward precision or recall:
 *
 *   | Operating_Point  | Viterbi bias |
 *   |------------------|--------------|
 *   | `high_precision` | `+2.0`       |
 *   | `balanced`       | ` 0.0`       |
 *   | `high_recall`    | `-2.0`       |
 *
 * The values below MUST stay in sync with the "Operating_Point → Viterbi
 * bias" table in `design.md`. Property 5 (see `operating-points.test.ts`)
 * pins this mapping against an independent reference.
 *
 * This module is side-effect free and safe to import from any context,
 * including the MV3 service worker.
 *
 * @see Requirements 3.3, 14.9
 */

import type { OperatingPoint } from '@shared/finding';

/**
 * Documented additive Viterbi bias applied to every non-`O` tag score for
 * each Operating_Point preset.
 *
 * Frozen so downstream callers cannot mutate the shared lookup.
 */
export const OPERATING_POINT_BIAS: Readonly<Record<OperatingPoint, number>> =
  Object.freeze({
    high_precision: 2.0,
    balanced: 0.0,
    high_recall: -2.0,
  } as const);

/**
 * Return the documented Viterbi bias for `op`.
 *
 * Pure function — no I/O, no mutation, no hidden state. Given the same
 * input it always returns the same output.
 */
export function biasFor(op: OperatingPoint): number {
  return OPERATING_POINT_BIAS[op];
}
