/**
 * Scan policy shape returned by the GET /policy endpoint.
 *
 * The org admin configures policies per URL pattern in DynamoDB.
 * The extension polls this endpoint on startup and every 15 minutes,
 * caching the result in memory for the SW lifetime.
 *
 * Individual trigger values:
 *   "manual"     — allow context-menu / keyboard-shortcut clicks on this URL.
 *                  (the toolbar icon always works regardless of policy.)
 *   "navigation" — scan when the tab finishes loading (CRM, email, HR apps).
 *                  Auto-scan; still gated by the user's `backgroundScan` opt-in.
 *   "form_submit"— scan on form submit / Enter key (traditional forms).
 *                  Auto-scan; still gated by the user's `backgroundScan` opt-in.
 *   "accumulate" — buffer typed text, scan after inactivity window (chat apps).
 *                  Auto-scan; still gated by the user's `backgroundScan` opt-in.
 *
 * `trigger` can be either a single string (legacy rows) or an array of
 * strings so one URL can allow BOTH manual scans AND, say, accumulate
 * auto-scans. Validators normalize to an array and expose it as
 * `triggers` via {@link normalizePolicyTriggers}.
 */
export type PolicyTrigger =
  | 'manual'
  | 'navigation'
  | 'form_submit'
  | 'accumulate';

export const POLICY_TRIGGERS: readonly PolicyTrigger[] = [
  'manual',
  'navigation',
  'form_submit',
  'accumulate',
] as const;

export interface ScanPolicy {
  urlPattern: string;
  /**
   * Either a single trigger (legacy) or an array of triggers (new).
   * Consumers should prefer {@link policyTriggers} over reading this
   * field directly — it's the only code that knows to normalize both
   * shapes.
   */
  trigger: PolicyTrigger | readonly PolicyTrigger[];
  enabled: boolean;
  /** Minutes of inactivity before flushing the accumulate buffer. */
  accumulateWindowMinutes?: number;
  /** Flush the buffer when it reaches this many characters. */
  accumulateMaxChars?: number;
  /** Override PII categories for this URL pattern. */
  categories?: string[];
  /** Override operating point for this URL pattern. */
  operatingPoint?: string;
  description?: string;
}

/**
 * Normalize a policy's `trigger` field (string or string[]) into a
 * `Set<PolicyTrigger>` suitable for membership checks. Unknown values
 * are silently dropped so a malformed DynamoDB row can't crash the SW.
 */
export function policyTriggers(p: ScanPolicy): ReadonlySet<PolicyTrigger> {
  const out = new Set<PolicyTrigger>();
  const raw = Array.isArray(p.trigger) ? p.trigger : [p.trigger];
  for (const t of raw) {
    if ((POLICY_TRIGGERS as readonly string[]).includes(t)) {
      out.add(t as PolicyTrigger);
    }
  }
  return out;
}

/** Returned when no policy matches — safe default: manual only. */
export const DEFAULT_POLICY: ScanPolicy = {
  urlPattern: '*',
  trigger: 'manual',
  enabled: true,
  description: 'Default: manual scan only',
};

export function isValidPolicy(x: unknown): x is ScanPolicy {
  if (typeof x !== 'object' || x === null) return false;
  const p = x as Record<string, unknown>;
  if (typeof p['urlPattern'] !== 'string') return false;
  if (typeof p['enabled'] !== 'boolean') return false;

  const rawTrigger = p['trigger'];
  if (Array.isArray(rawTrigger)) {
    if (rawTrigger.length === 0) return false;
    for (const t of rawTrigger) {
      if (!(POLICY_TRIGGERS as readonly string[]).includes(t as string)) {
        return false;
      }
    }
    return true;
  }
  return (POLICY_TRIGGERS as readonly string[]).includes(rawTrigger as string);
}
