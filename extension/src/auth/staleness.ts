/**
 * Token staleness predicate.
 *
 * A token is considered stale once the current time is within the
 * {@link STALENESS_WINDOW_MS} refresh window of the token's expiry. The
 * Upload_Service consults this predicate before issuing an S3 upload and
 * refreshes the ID token through the Cognito refresh-token flow whenever
 * the predicate holds.
 *
 * Both `now` and `expiresAt` are expressed as millisecond Unix timestamps
 * (i.e., `Date.now()` units) so callers do not need to convert between
 * seconds and milliseconds at the boundary.
 *
 * @see Requirement 5.3
 */

/**
 * Refresh-ahead window: begin treating a token as stale this many
 * milliseconds before its hard expiry. Five minutes matches the window
 * mandated by Requirement 5.3.
 */
export const STALENESS_WINDOW_MS = 5 * 60 * 1000;

/**
 * @returns `true` iff `now >= expiresAt - STALENESS_WINDOW_MS`, i.e. the
 *   token has either already expired or is within the refresh-ahead
 *   window and should be refreshed before use.
 */
export function isStale(now: number, expiresAt: number): boolean {
  return now >= expiresAt - STALENESS_WINDOW_MS;
}
