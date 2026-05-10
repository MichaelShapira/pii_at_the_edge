/**
 * Property-based tests for the {@link Settings} persistence layer.
 *
 * Exercises {@link loadSettings}, {@link saveSettings}, and {@link onChange}
 * against an in-memory `chrome.storage` mock. The mock preserves the two
 * key behaviours the module relies on:
 *
 *   1. `storage.sync` / `storage.local` each expose promise-based `get`,
 *      `set`, and `clear` methods backed by a `Map`.
 *   2. `storage.onChanged` fans out a change event (`{ newValue, oldValue }`)
 *      for every key mutated by a `.set` call, scoped to the area that was
 *      written.
 *
 * @see Requirements 2.2, 2.6, 3.2 (Property 4)
 */

import { beforeEach, describe, expect, test, vi } from 'vitest';
import fc from 'fast-check';

import {
  MASKING_CHARACTERS,
  type Settings,
} from './settings';
import { OPERATING_POINTS, PII_CATEGORIES } from './finding';
import { loadSettings, onChange, saveSettings } from './settings-store';

// ---------------------------------------------------------------------------
// In-memory chrome.storage mock
// ---------------------------------------------------------------------------

type AreaName = 'sync' | 'local' | 'managed' | 'session';

type ChangeListener = (
  changes: Record<string, { newValue?: unknown; oldValue?: unknown }>,
  areaName: AreaName,
) => void;

interface MockArea {
  get(key: string): Promise<Record<string, unknown>>;
  set(obj: Record<string, unknown>): Promise<void>;
  clear(): Promise<void>;
  /** Raw backing map, exposed so tests can swap in throwing behaviour. */
  __store: Map<string, unknown>;
}

interface ChromeMock {
  storage: {
    sync: MockArea;
    local: MockArea;
    onChanged: {
      addListener: (l: ChangeListener) => void;
      removeListener: (l: ChangeListener) => void;
      __listeners: Set<ChangeListener>;
    };
  };
  runtime: {
    lastError: { message: string } | undefined;
    id: string;
    getURL: (p: string) => string;
  };
  notifications: {
    create: ReturnType<typeof vi.fn>;
  };
}

let chromeMock: ChromeMock;

function makeArea(
  areaName: 'sync' | 'local',
  onChangedListeners: Set<ChangeListener>,
): MockArea {
  const store = new Map<string, unknown>();
  return {
    __store: store,
    async get(key: string) {
      const out: Record<string, unknown> = {};
      if (store.has(key)) out[key] = store.get(key);
      return out;
    },
    async set(obj: Record<string, unknown>) {
      const changes: Record<
        string,
        { newValue?: unknown; oldValue?: unknown }
      > = {};
      for (const [k, v] of Object.entries(obj)) {
        const oldValue = store.get(k);
        store.set(k, v);
        const entry: { newValue?: unknown; oldValue?: unknown } = {
          newValue: v,
        };
        if (oldValue !== undefined) entry.oldValue = oldValue;
        changes[k] = entry;
      }
      // Fan out synchronously — matches Chrome's observable ordering closely
      // enough for the round-trip assertions below.
      for (const listener of onChangedListeners) {
        listener(changes, areaName);
      }
    },
    async clear() {
      store.clear();
    },
  };
}

function installChromeMock(): ChromeMock {
  const listeners = new Set<ChangeListener>();
  const mock: ChromeMock = {
    storage: {
      sync: makeArea('sync', listeners),
      local: makeArea('local', listeners),
      onChanged: {
        addListener: (l) => {
          listeners.add(l);
        },
        removeListener: (l) => {
          listeners.delete(l);
        },
        __listeners: listeners,
      },
    },
    runtime: {
      lastError: undefined,
      id: 'test-ext',
      getURL: (p: string) => `chrome-extension://test/${p}`,
    },
    notifications: {
      create: vi.fn((_opts: unknown, cb?: (id: string) => void) => {
        if (typeof cb === 'function') cb('notif-id');
      }),
    },
  };
  vi.stubGlobal('chrome', mock);
  return mock;
}

function clearStorage(): void {
  chromeMock.storage.sync.__store.clear();
  chromeMock.storage.local.__store.clear();
}

beforeEach(() => {
  // Reset the module-level `notified` latch inside settings-store by
  // re-installing a fresh chrome mock for every test. The module itself
  // has no reset hook, but the tests below do not depend on observing the
  // exactly-once notification behaviour.
  vi.unstubAllGlobals();
  chromeMock = installChromeMock();
});

// ---------------------------------------------------------------------------
// Settings arbitrary
// ---------------------------------------------------------------------------

const settingsArb: fc.Arbitrary<Settings> = fc.record({
  categories: fc.record(
    Object.fromEntries(PII_CATEGORIES.map((c) => [c, fc.boolean()])) as {
      [K in (typeof PII_CATEGORIES)[number]]: fc.Arbitrary<boolean>;
    },
  ),
  operatingPoint: fc.constantFrom(...OPERATING_POINTS),
  redaction: fc.record({
    enabled: fc.boolean(),
    maskingCharacter: fc.constantFrom(...MASKING_CHARACTERS),
    alsoRedactInputFields: fc.boolean(),
  }),
  triggers: fc.record({
    icon_click: fc.constant(true as const),
    enter_key: fc.boolean(),
    context_menu: fc.boolean(),
    keyboard_shortcut: fc.boolean(),
    form_submit: fc.boolean(),
  }),
  upload: fc.record({
    autoUpload: fc.boolean(),
    backgroundScan: fc.boolean(),
  }),
  demo: fc.record({
    linkMintUrl: fc.oneof(fc.constant(''), fc.webUrl()),
  }),
  model: fc.record({
    source: fc.constantFrom('default' as const, 'finetuned' as const),
    finetunedUrl: fc.oneof(fc.constant(''), fc.webUrl()),
  }),
}) as fc.Arbitrary<Settings>;

// ---------------------------------------------------------------------------
// Property 4: round-trip through storage
// ---------------------------------------------------------------------------

describe('Property 4: settings persist through storage round-trip', () => {
  test('round-trip via storage.sync', async () => {
    await fc.assert(
      fc.asyncProperty(settingsArb, async (s) => {
        clearStorage();
        await saveSettings(s);
        const r = await loadSettings();
        expect(r).toEqual(s);
      }),
      { numRuns: 100 },
    );
  });

  test('round-trip via storage.local fallback', async () => {
    await fc.assert(
      fc.asyncProperty(settingsArb, async (s) => {
        clearStorage();
        // Force sync.set to throw so saveSettings falls back to local.
        const origSyncSet = chromeMock.storage.sync.set;
        chromeMock.storage.sync.set = () => {
          throw new Error('sync quota exceeded');
        };
        // Force sync.get to throw so loadSettings falls back to local too.
        const origSyncGet = chromeMock.storage.sync.get;
        chromeMock.storage.sync.get = () => {
          throw new Error('sync unavailable');
        };
        try {
          await saveSettings(s);
          // Sanity: the value landed in local, not sync.
          expect(chromeMock.storage.local.__store.get('settings')).toEqual(s);
          expect(chromeMock.storage.sync.__store.has('settings')).toBe(false);

          const r = await loadSettings();
          expect(r).toEqual(s);
        } finally {
          chromeMock.storage.sync.set = origSyncSet;
          chromeMock.storage.sync.get = origSyncGet;
        }
      }),
      { numRuns: 100 },
    );
  });

  test('onChange receives parsed settings', async () => {
    await fc.assert(
      fc.asyncProperty(settingsArb, async (s) => {
        clearStorage();
        const received: Settings[] = [];
        const unsubscribe = onChange((next) => {
          received.push(next);
        });
        try {
          await saveSettings(s);
          expect(received).toHaveLength(1);
          expect(received[0]).toEqual(s);
        } finally {
          unsubscribe();
        }
      }),
      { numRuns: 100 },
    );
  });
});
