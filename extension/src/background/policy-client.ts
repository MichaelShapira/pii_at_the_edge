/**
 * Fetches the org scan policy for a given URL from the policy API.
 *
 * Caches the result in memory for CACHE_TTL_MS to avoid hammering the
 * API on every navigation event. The cache is keyed by URL so different
 * sites get their own policy without cross-contamination.
 *
 * Falls back to DEFAULT_POLICY on any network or parse error so the
 * extension degrades gracefully when the policy service is unreachable.
 */

import { DEFAULT_POLICY, isValidPolicy, type ScanPolicy } from '@shared/scan-policy';

/** How long to cache a policy response before re-fetching. */
const CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes

interface CacheEntry {
  policy: ScanPolicy;
  fetchedAt: number;
}

const cache = new Map<string, CacheEntry>();

export class PolicyClient {
  constructor(
    private readonly apiUrl: string,
    private readonly getIdToken: () => Promise<string | null>,
  ) {}

  /**
   * Return the policy for `url`. Uses the in-memory cache; re-fetches
   * when the entry is older than CACHE_TTL_MS.
   */
  async getPolicy(url: string): Promise<ScanPolicy> {
    const now = Date.now();
    const cached = cache.get(url);
    if (cached && now - cached.fetchedAt < CACHE_TTL_MS) {
      return cached.policy;
    }

    const policy = await this.fetchPolicy(url);
    cache.set(url, { policy, fetchedAt: now });
    return policy;
  }

  /** Invalidate the entire cache (e.g., after sign-in). */
  invalidate(): void {
    cache.clear();
  }

  private async fetchPolicy(url: string): Promise<ScanPolicy> {
    try {
      const idToken = await this.getIdToken();
      if (!idToken) return DEFAULT_POLICY;

      const endpoint = `${this.apiUrl}policy?url=${encodeURIComponent(url)}`;
      const res = await fetch(endpoint, {
        headers: { Authorization: idToken },
      });

      if (!res.ok) {
        console.warn(`[policy-client] GET /policy returned ${res.status} for ${url}`);
        return DEFAULT_POLICY;
      }

      const json = await res.json();
      if (!isValidPolicy(json)) {
        console.warn('[policy-client] invalid policy response:', json);
        return DEFAULT_POLICY;
      }

      console.log(`[policy-client] policy for ${url}:`, json.trigger, json.enabled);
      return json;
    } catch (err) {
      console.warn('[policy-client] fetch failed, using default policy:', err);
      return DEFAULT_POLICY;
    }
  }
}
