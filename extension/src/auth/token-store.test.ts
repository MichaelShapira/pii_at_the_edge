/**
 * Property-based tests for the encrypted token store.
 *
 * Covers the AES-GCM round-trip property in isolation (no `chrome.storage`
 * needed) and an end-to-end `saveTokens` / `loadTokens` round-trip that
 * exercises the full HKDF → encrypt → persist → load → decrypt path
 * against an in-memory `chrome.storage.local` mock.
 *
 * @see Requirement 5.2 (Property 9)
 */

import { beforeEach, describe, expect, test, vi } from 'vitest';
import fc from 'fast-check';

import {
  __resetKeyCacheForTests,
  clearTokens,
  decryptJson,
  encryptJson,
  loadTokens,
  saveTokens,
  type TokenSet,
} from './token-store';

// ---------------------------------------------------------------------------
// In-memory chrome.storage.local mock
// ---------------------------------------------------------------------------

interface MockArea {
  get(key: string | string[]): Promise<Record<string, unknown>>;
  set(obj: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
  clear(): Promise<void>;
  __store: Map<string, unknown>;
}

function makeArea(): MockArea {
  const store = new Map<string, unknown>();
  return {
    __store: store,
    async get(key) {
      const keys = Array.isArray(key) ? key : [key];
      const out: Record<string, unknown> = {};
      for (const k of keys) {
        if (store.has(k)) out[k] = store.get(k);
      }
      return out;
    },
    async set(obj) {
      for (const [k, v] of Object.entries(obj)) store.set(k, v);
    },
    async remove(keys) {
      const ks = Array.isArray(keys) ? keys : [keys];
      for (const k of ks) store.delete(k);
    },
    async clear() {
      store.clear();
    },
  };
}

let localArea: MockArea;

function installChromeMock(): void {
  localArea = makeArea();
  vi.stubGlobal('chrome', {
    storage: { local: localArea },
    runtime: { id: 'test-extension-id' },
  });
}

beforeEach(() => {
  vi.unstubAllGlobals();
  installChromeMock();
  __resetKeyCacheForTests();
});

// ---------------------------------------------------------------------------
// Arbitraries
// ---------------------------------------------------------------------------

/**
 * Arbitrary unicode string. Constrained to a sensible length (<= 4096
 * chars) so each run stays fast while still exercising multi-byte UTF-8
 * sequences and the empty string.
 */
const plaintextArb = fc.string({ maxLength: 4096 });

const tokenSetArb: fc.Arbitrary<TokenSet> = fc.record({
  idToken: fc.string({ maxLength: 512 }),
  refreshToken: fc.string({ maxLength: 512 }),
  expiresAt: fc.integer({ min: 0, max: 2 ** 31 - 1 }),
});

// ---------------------------------------------------------------------------
// Property 9: AES-GCM round-trip
// ---------------------------------------------------------------------------

describe('Property 9: token encryption round-trip', () => {
  test('decryptJson(encryptJson(s, k), k) === s for random strings and keys', async () => {
    await fc.assert(
      fc.asyncProperty(plaintextArb, async (s) => {
        // Fresh AES-GCM key per iteration — exercises the property
        // across a wide range of keys, not just the one HKDF derives.
        const k = await crypto.subtle.generateKey(
          { name: 'AES-GCM', length: 256 },
          true,
          ['encrypt', 'decrypt'],
        );
        const env = await encryptJson(s, k);
        const decoded = await decryptJson(env, k);
        expect(decoded).toBe(s);
      }),
      { numRuns: 100 },
    );
  });

  test('different keys cannot decrypt each other', async () => {
    // Sanity check: the round-trip property would trivially hold if
    // encryptJson were the identity. Assert that decryption under a
    // *different* key reliably fails.
    const k1 = await crypto.subtle.generateKey(
      { name: 'AES-GCM', length: 256 },
      true,
      ['encrypt', 'decrypt'],
    );
    const k2 = await crypto.subtle.generateKey(
      { name: 'AES-GCM', length: 256 },
      true,
      ['encrypt', 'decrypt'],
    );
    const env = await encryptJson('secret-payload', k1);
    await expect(decryptJson(env, k2)).rejects.toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// End-to-end: saveTokens → loadTokens → clearTokens
// ---------------------------------------------------------------------------

describe('saveTokens / loadTokens / clearTokens round-trip', () => {
  test('loadTokens returns null when nothing is stored', async () => {
    expect(await loadTokens()).toBeNull();
  });

  test('saveTokens → loadTokens returns equal TokenSet', async () => {
    await fc.assert(
      fc.asyncProperty(tokenSetArb, async (tokens) => {
        await localArea.clear();
        __resetKeyCacheForTests();
        await saveTokens(tokens);
        const loaded = await loadTokens();
        expect(loaded).toEqual(tokens);
      }),
      { numRuns: 20 },
    );
  });

  test('clearTokens removes both ciphertext and salt', async () => {
    await saveTokens({
      idToken: 'id',
      refreshToken: 'refresh',
      expiresAt: 1_700_000_000_000,
    });
    expect(localArea.__store.has('token-store:encrypted')).toBe(true);
    expect(localArea.__store.has('token-store:salt')).toBe(true);

    await clearTokens();
    expect(localArea.__store.has('token-store:encrypted')).toBe(false);
    expect(localArea.__store.has('token-store:salt')).toBe(false);
  });

  test('loadTokens returns null on tampered ciphertext', async () => {
    await saveTokens({
      idToken: 'id',
      refreshToken: 'refresh',
      expiresAt: 1_700_000_000_000,
    });
    // Corrupt the ciphertext — AES-GCM auth-tag validation must fail and
    // loadTokens must surface the failure as a clean `null`, not a throw.
    const encoded = localArea.__store.get('token-store:encrypted') as {
      iv: string;
      ciphertext: string;
    };
    // Flip every char of the ciphertext's final byte-position to guarantee
    // the decoded bytes differ (a naïve `'A'` substitution could match the
    // original char when the payload happens to end in `'A'`).
    const last = encoded.ciphertext.slice(-1);
    const replacement = last === 'A' ? 'B' : 'A';
    const tampered = {
      ...encoded,
      ciphertext: encoded.ciphertext.slice(0, -1) + replacement,
    };
    localArea.__store.set('token-store:encrypted', tampered);

    expect(await loadTokens()).toBeNull();
  });
});
