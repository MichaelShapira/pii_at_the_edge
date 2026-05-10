/**
 * Offline queue for Parquet findings files that could not be uploaded
 * to S3. Bounded at {@link MAX_QUEUE_SIZE} = 50 entries per
 * Requirement 6.6.
 *
 * Persistence model
 * -----------------
 * Every queued item is stored as its own key in `chrome.storage.local`:
 *
 *     queue:<epochMs>_<uuid> → { key: string, body: base64url, retries: number }
 *
 * `chrome.storage.local` only permits JSON-serialisable values, so the
 * raw `Uint8Array` body is base64url-encoded at rest. Using one key per
 * entry (rather than a single "queue" array) means:
 *
 *   - we never rewrite the whole queue to enqueue or remove a single
 *     item — each `storage.local.set` / `.remove` touches one key;
 *   - the `epochMs_uuid` prefix sorts lexicographically in insertion
 *     order, because the millisecond timestamp dominates and ties are
 *     broken by the UUIDv4 suffix.
 *
 * Invariants (Property 13)
 * ------------------------
 *   1. The number of keys under {@link QUEUE_KEY_PREFIX} never exceeds
 *      {@link MAX_QUEUE_SIZE}. {@link OfflineQueue.enqueue} rejects with
 *      {@link QueueFullError} when the queue is full.
 *   2. Exactly one warning notification is emitted per "full-queue
 *      burst": the first rejection after a drain-induced reset flips
 *      the internal latch; subsequent rejections in the same burst do
 *      not renotify. Any successful drain clears the latch.
 *   3. `isPaused()` returns `true` iff `size() >= MAX_QUEUE_SIZE`; the
 *      service worker consults this to pause new scans until at least
 *      one drain succeeds.
 *
 * @see Requirement 6.6
 * @see design.md Property 13 (Offline queue invariant)
 */

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Maximum number of pending files held in `chrome.storage.local`. */
export const MAX_QUEUE_SIZE = 50;

/** Common prefix for every queue key in `chrome.storage.local`. */
export const QUEUE_KEY_PREFIX = 'queue:';

/** Notification title used when the queue is first saturated. */
export const QUEUE_FULL_TITLE = 'Findings queue full';

/** Notification body used when the queue is first saturated. */
export const QUEUE_FULL_MESSAGE =
  'Pausing new scans until uploads succeed.';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** One queued Parquet upload, serialised at rest as {@link StoredItem}. */
export interface QueueItem {
  /** S3 object key (including partition prefix). */
  key: string;
  /** Parquet bytes. */
  body: Uint8Array;
  /** Retry counter; incremented by {@link OfflineQueue.drain} on failure. */
  retries: number;
}

/** JSON-friendly on-disk shape. `body` is base64url-encoded. */
interface StoredItem {
  key: string;
  body: string;
  retries: number;
}

/**
 * Injectable side effects. Both are optional — production callers pass a
 * `notify` that wraps `chrome.notifications.create`; tests leave it out
 * and rely on the latch-tracking property instead.
 */
export interface OfflineQueueDeps {
  /** User-visible warning emitter. No-op by default. */
  notify?: (title: string, message: string) => void;
  /** Millisecond clock; defaults to {@link Date.now}. */
  now?: () => number;
}

/** Thrown by {@link OfflineQueue.enqueue} when the queue is saturated. */
export class QueueFullError extends Error {
  constructor() {
    super('offline queue is full');
    this.name = 'QueueFullError';
  }
}

// ---------------------------------------------------------------------------
// Base64url helpers (duplicated from token-store for now — see note)
// ---------------------------------------------------------------------------
//
// These are the same helpers used by `auth/token-store.ts`. Kept local
// here so the two modules stay independently testable; a future refactor
// can lift them into a shared `shared/base64url.ts` if a third caller
// appears.

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    const slice = bytes.subarray(i, i + CHUNK);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(str: string): Uint8Array {
  const padded =
    str.replace(/-/g, '+').replace(/_/g, '/') +
    '==='.slice((str.length + 3) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

// ---------------------------------------------------------------------------
// OfflineQueue
// ---------------------------------------------------------------------------

export class OfflineQueue {
  /**
   * Latch that flips `true` on the first full-queue rejection of a burst
   * and stays `true` until any successful drain resets it to `false`.
   * Guarantees the "exactly one warning per full-queue rejection burst"
   * half of Property 13.
   */
  private fullBurstNotified = false;

  constructor(private readonly deps: OfflineQueueDeps = {}) {}

  /** Current number of entries. */
  async size(): Promise<number> {
    return (await this.allQueueKeys()).length;
  }

  /**
   * `true` iff the queue is at capacity — the SW pauses new scans while
   * this is the case, per Requirement 6.6.
   */
  async isPaused(): Promise<boolean> {
    return (await this.size()) >= MAX_QUEUE_SIZE;
  }

  /**
   * Add `item` to the back of the queue. Throws {@link QueueFullError}
   * when the queue already holds {@link MAX_QUEUE_SIZE} entries; on the
   * *first* such rejection since the last successful drain this also
   * fires the one-shot warning notification.
   */
  async enqueue(item: QueueItem): Promise<string> {
    const current = await this.size();
    if (current >= MAX_QUEUE_SIZE) {
      if (!this.fullBurstNotified) {
        this.fullBurstNotified = true;
        this.deps.notify?.(QUEUE_FULL_TITLE, QUEUE_FULL_MESSAGE);
      }
      throw new QueueFullError();
    }
    const queueKey = this.newKey();
    const stored: StoredItem = {
      key: item.key,
      body: toBase64Url(item.body),
      retries: item.retries,
    };
    await chrome.storage.local.set({ [queueKey]: stored });
    return queueKey;
  }

  /**
   * Return the oldest queued item without removing it, or `null` if the
   * queue is empty. Used by tests; the drain loop uses the same ordering
   * internally.
   */
  async peek(): Promise<{ queueKey: string; item: QueueItem } | null> {
    const keys = await this.allQueueKeys();
    if (keys.length === 0) return null;
    const queueKey = keys[0]!;
    const got = await chrome.storage.local.get(queueKey);
    const stored = got[queueKey] as StoredItem | undefined;
    if (!stored) return null;
    return { queueKey, item: decode(stored) };
  }

  /**
   * Delete a single queue entry by its queue key. No-ops if the key is
   * already gone (e.g., two concurrent drains raced).
   */
  async remove(queueKey: string): Promise<void> {
    await chrome.storage.local.remove(queueKey);
  }

  /**
   * Attempt to upload each queued item in insertion order by calling
   * `tryUpload`. On success the entry is removed and the full-burst
   * latch is reset so the next saturation produces a fresh
   * notification. On failure the entry stays in the queue with its
   * `retries` counter incremented, and drain stops so the caller can
   * schedule another attempt later (the S3 uploader already does its
   * own bounded retry — this outer loop is intentionally coarse).
   *
   * Returns the number of items successfully drained in this call.
   */
  async drain(
    tryUpload: (item: QueueItem) => Promise<void>,
  ): Promise<{ drained: number }> {
    const keys = await this.allQueueKeys();
    let drained = 0;
    for (const queueKey of keys) {
      const got = await chrome.storage.local.get(queueKey);
      const stored = got[queueKey] as StoredItem | undefined;
      if (!stored) continue; // raced with another drain/remove
      const item = decode(stored);
      try {
        await tryUpload(item);
        await chrome.storage.local.remove(queueKey);
        drained++;
        // Any successful drain opens a fresh notification burst.
        this.fullBurstNotified = false;
      } catch {
        // Leave the entry in place, bump retries, and stop — the caller
        // will retry later via another drain() invocation.
        const bumped: StoredItem = { ...stored, retries: stored.retries + 1 };
        await chrome.storage.local.set({ [queueKey]: bumped });
        break;
      }
    }
    return { drained };
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  /**
   * Return all queue keys sorted ascending. Insertion order is preserved
   * because the `<epochMs>_<uuid>` prefix sorts lexicographically in the
   * same order.
   */
  private async allQueueKeys(): Promise<string[]> {
    // `storage.local.get(null)` returns every key/value pair in the area.
    const all = (await chrome.storage.local.get(null)) as Record<
      string,
      unknown
    >;
    return Object.keys(all).filter(isQueueKey).sort();
  }

  private newKey(): string {
    const now = (this.deps.now ?? Date.now)();
    const uuid = globalThis.crypto.randomUUID();
    return `${QUEUE_KEY_PREFIX}${now}_${uuid}`;
  }
}

// ---------------------------------------------------------------------------
// Module-private helpers
// ---------------------------------------------------------------------------

function isQueueKey(k: string): boolean {
  return k.startsWith(QUEUE_KEY_PREFIX);
}

function decode(stored: StoredItem): QueueItem {
  return {
    key: stored.key,
    body: fromBase64Url(stored.body),
    retries: stored.retries,
  };
}
