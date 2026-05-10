/**
 * Property-based tests for {@link OfflineQueue}.
 *
 * Exercises the two halves of Property 13 (Requirement 6.6):
 *
 *   - **Size bound** — no sequence of enqueue/drain operations can push
 *     `size()` above {@link MAX_QUEUE_SIZE}.
 *   - **One warning per full-queue burst** — a burst is the maximal run
 *     of `enqueue` rejections between two successful drains; each burst
 *     produces exactly one `notify(...)` call.
 *
 * The test model mirrors the module's own latch: increment the expected
 * notification count the first time an enqueue is rejected after the
 * last successful drain, leave it alone for subsequent rejections, and
 * reset the latch whenever a drain actually removes an entry.
 *
 * @see design.md Property 13 (Offline queue invariant)
 * @see Requirement 6.6
 */

import fc from 'fast-check';
import { beforeEach, describe, expect, test, vi } from 'vitest';

import {
  MAX_QUEUE_SIZE,
  OfflineQueue,
  QUEUE_FULL_MESSAGE,
  QUEUE_FULL_TITLE,
  QUEUE_KEY_PREFIX,
  QueueFullError,
} from './offline-queue';

// ---------------------------------------------------------------------------
// Minimal in-memory chrome.storage.local mock
// ---------------------------------------------------------------------------
// Only the three operations the queue touches: get(keyOrNull), set(obj),
// and remove(keyOrKeys). Every call returns a resolved Promise so the
// production code path (which always awaits) behaves identically.

let store: Map<string, unknown>;

function installChromeMock(): void {
  store = new Map<string, unknown>();
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        async get(key: string | string[] | null) {
          if (key === null || key === undefined) {
            return Object.fromEntries(store.entries());
          }
          const keys = Array.isArray(key) ? key : [key];
          const out: Record<string, unknown> = {};
          for (const k of keys) if (store.has(k)) out[k] = store.get(k);
          return out;
        },
        async set(obj: Record<string, unknown>) {
          for (const [k, v] of Object.entries(obj)) store.set(k, v);
        },
        async remove(keys: string | string[]) {
          const ks = Array.isArray(keys) ? keys : [keys];
          for (const k of ks) store.delete(k);
        },
      },
    },
    runtime: { id: 'test-extension-id' },
  });
}

beforeEach(() => {
  vi.unstubAllGlobals();
  installChromeMock();
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function sampleItem() {
  return { key: 'k', body: new Uint8Array([0, 1, 2]), retries: 0 };
}

/**
 * Monotonic clock. The queue key prefix is `<epochMs>_<uuid>`; fast-check
 * can generate enough operations in the same millisecond that two
 * {@link Date.now} readings collide and the lexicographic ordering is
 * decided by the UUID suffix (which randomises insertion order relative
 * to the real insertion order). A monotonic clock keeps keys unique and
 * preserves insertion order for deterministic tests.
 */
function makeMonotonicNow(): () => number {
  let t = Date.now();
  return () => t++;
}

// ---------------------------------------------------------------------------
// Unit-style sanity tests
// ---------------------------------------------------------------------------

describe('OfflineQueue basic behaviour', () => {
  test('enqueue + size round-trip', async () => {
    const q = new OfflineQueue({ now: makeMonotonicNow() });
    expect(await q.size()).toBe(0);
    await q.enqueue(sampleItem());
    expect(await q.size()).toBe(1);
  });

  test('rejects with QueueFullError at capacity', async () => {
    const notify = vi.fn();
    const q = new OfflineQueue({ notify, now: makeMonotonicNow() });
    for (let i = 0; i < MAX_QUEUE_SIZE; i++) await q.enqueue(sampleItem());
    await expect(q.enqueue(sampleItem())).rejects.toBeInstanceOf(QueueFullError);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(QUEUE_FULL_TITLE, QUEUE_FULL_MESSAGE);
    expect(await q.isPaused()).toBe(true);
  });

  test('subsequent rejections in the same burst do not renotify', async () => {
    const notify = vi.fn();
    const q = new OfflineQueue({ notify, now: makeMonotonicNow() });
    for (let i = 0; i < MAX_QUEUE_SIZE; i++) await q.enqueue(sampleItem());
    for (let i = 0; i < 5; i++) {
      await expect(q.enqueue(sampleItem())).rejects.toBeInstanceOf(
        QueueFullError,
      );
    }
    expect(notify).toHaveBeenCalledTimes(1);
  });

  test('a successful drain resets the burst latch', async () => {
    const notify = vi.fn();
    const q = new OfflineQueue({ notify, now: makeMonotonicNow() });
    for (let i = 0; i < MAX_QUEUE_SIZE; i++) await q.enqueue(sampleItem());
    await expect(q.enqueue(sampleItem())).rejects.toBeInstanceOf(QueueFullError);
    expect(notify).toHaveBeenCalledTimes(1);

    // Drain exactly one — opens a fresh burst. Subsequent items fail so
    // drain stops after the first success.
    let calls = 0;
    const { drained } = await q.drain(async () => {
      calls++;
      if (calls >= 2) throw new Error('stop');
    });
    expect(drained).toBe(1);

    // Refill back to capacity and reject again; the fresh burst triggers
    // a second notify.
    await q.enqueue(sampleItem());
    expect(await q.size()).toBe(MAX_QUEUE_SIZE);
    await expect(q.enqueue(sampleItem())).rejects.toBeInstanceOf(QueueFullError);
    expect(notify).toHaveBeenCalledTimes(2);
  });

  test('drain preserves insertion order and removes delivered items', async () => {
    const q = new OfflineQueue({ now: makeMonotonicNow() });
    const seen: string[] = [];
    for (const k of ['a', 'b', 'c']) {
      await q.enqueue({ key: k, body: new Uint8Array([1]), retries: 0 });
    }
    await q.drain(async (item) => {
      seen.push(item.key);
    });
    expect(seen).toEqual(['a', 'b', 'c']);
    expect(await q.size()).toBe(0);
  });

  test('drain stops on first failure and bumps retries', async () => {
    const q = new OfflineQueue({ now: makeMonotonicNow() });
    for (const k of ['a', 'b', 'c']) {
      await q.enqueue({ key: k, body: new Uint8Array([1]), retries: 0 });
    }
    let calls = 0;
    const { drained } = await q.drain(async () => {
      calls++;
      if (calls === 2) throw new Error('nope');
    });
    expect(drained).toBe(1);
    expect(calls).toBe(2);
    expect(await q.size()).toBe(2);
    const head = await q.peek();
    expect(head?.item.key).toBe('b');
    expect(head?.item.retries).toBe(1);
  });

  test('all persisted keys share the queue prefix', async () => {
    const q = new OfflineQueue({ now: makeMonotonicNow() });
    await q.enqueue(sampleItem());
    await q.enqueue(sampleItem());
    for (const k of store.keys()) {
      expect(k.startsWith(QUEUE_KEY_PREFIX)).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// Property 13: size ≤ 50 and exactly one warning per full-queue burst
// ---------------------------------------------------------------------------

type Op = { type: 'enqueue' } | { type: 'drain'; allSucceed: boolean };

const opArb: fc.Arbitrary<Op> = fc.oneof(
  // Weighted heavily toward enqueue so runs regularly hit the cap.
  { arbitrary: fc.constant<Op>({ type: 'enqueue' }), weight: 4 },
  {
    arbitrary: fc
      .boolean()
      .map<Op>((allSucceed) => ({ type: 'drain', allSucceed })),
    weight: 1,
  },
);

const opsArb = fc.array(opArb, { minLength: 0, maxLength: 200 });

describe('Property 13: offline queue invariant (Requirement 6.6)', () => {
  test('size <= 50 at all times; exactly one notification per full-queue burst', async () => {
    await fc.assert(
      fc.asyncProperty(opsArb, async (ops) => {
        // Reset storage at the start of each property iteration.
        installChromeMock();

        let notifications = 0;
        const q = new OfflineQueue({
          notify: () => {
            notifications++;
          },
          now: makeMonotonicNow(),
        });

        // Model of the module's latch. We flip `burstActive` to true on
        // the first full-queue rejection after a successful drain (which
        // is exactly when the module fires `notify`), and reset it the
        // next time `drained > 0`.
        let burstActive = false;
        let expectedNotifications = 0;

        for (const op of ops) {
          if (op.type === 'enqueue') {
            try {
              await q.enqueue(sampleItem());
            } catch (e) {
              expect(e).toBeInstanceOf(QueueFullError);
              if (!burstActive) {
                burstActive = true;
                expectedNotifications++;
              }
            }
          } else {
            const { drained } = await q.drain(async () => {
              if (!op.allSucceed) throw new Error('transient');
            });
            if (drained > 0) burstActive = false;
          }

          // Size bound holds continuously.
          const sz = await q.size();
          expect(sz).toBeLessThanOrEqual(MAX_QUEUE_SIZE);
          // isPaused ↔ size >= cap.
          expect(await q.isPaused()).toBe(sz >= MAX_QUEUE_SIZE);
        }

        expect(notifications).toBe(expectedNotifications);
      }),
      { numRuns: 100 },
    );
  });
});
