/**
 * Encrypted token storage for the PKCE auth client.
 *
 * Cognito ID and refresh tokens are persisted to `chrome.storage.local`
 * as AES-GCM ciphertext. The encryption key is derived via HKDF-SHA256
 * from the extension's stable runtime id combined with a 16-byte random
 * salt that is generated once on first use and persisted under a
 * dedicated `storage.local` key.
 *
 * Deriving per-install keys (rather than a single global key baked into
 * the source) ensures that:
 *
 *   - Tokens from one install cannot be decrypted by another install
 *     that somehow shares the same `chrome.runtime.id`.
 *   - An attacker who reads only the ciphertext from `storage.local`
 *     cannot decrypt it without also holding the salt *and* running
 *     inside the extension context to obtain `chrome.runtime.id`.
 *
 * The {@link encryptJson} / {@link decryptJson} helpers are exported so
 * the property-based tests can exercise the round-trip without touching
 * `chrome.storage.local` directly.
 *
 * @see Requirement 5.2
 */

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** `storage.local` key under which the HKDF salt is persisted. */
const SALT_KEY = 'token-store:salt';

/** `storage.local` key under which the encrypted token set is persisted. */
const CIPHERTEXT_KEY = 'token-store:encrypted';

/** HKDF `info` parameter; versioned to allow future migrations. */
const HKDF_INFO = 'pii-detection-extension/token-store/v1';

/** AES-GCM derived key length, in bits. */
const AES_KEY_LENGTH_BITS = 256;

/** AES-GCM IV length, in bytes. 12 bytes is the AES-GCM recommendation. */
const IV_LENGTH_BYTES = 12;

/** HKDF salt length, in bytes. 16 bytes matches NIST SP 800-108 guidance. */
const SALT_LENGTH_BYTES = 16;

/**
 * Fallback identifier used when `chrome.runtime.id` is unavailable (e.g.,
 * in Vitest test runs). Not a security boundary — tests never rely on
 * this being secret, and real installs always have a stable runtime id.
 */
const FALLBACK_EXTENSION_ID = 'test-extension-id';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * Minimal token set persisted to `storage.local`. Mirrors the shape used
 * by the PKCE auth client (see `src/auth/pkce-client.ts`).
 */
export interface TokenSet {
  /** Cognito ID token (JWT). */
  idToken: string;
  /** Cognito refresh token. */
  refreshToken: string;
  /** Hard expiry of `idToken` as a millisecond Unix timestamp. */
  expiresAt: number;
}

/** AES-GCM ciphertext envelope used by {@link encryptJson}/{@link decryptJson}. */
export interface Envelope {
  iv: Uint8Array;
  ciphertext: Uint8Array;
}

/** On-disk encoding of {@link Envelope}. Base64url fits `storage.local`'s JSON. */
interface EncodedEnvelope {
  iv: string;
  ciphertext: string;
}

// ---------------------------------------------------------------------------
// Base64url helpers (no padding, URL-safe alphabet)
// ---------------------------------------------------------------------------

function toBase64Url(bytes: Uint8Array): string {
  // `btoa` takes a binary string. Build it chunk-wise to avoid blowing the
  // argument-length limit on very large inputs.
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    const slice = bytes.subarray(i, i + CHUNK);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(str: string): Uint8Array {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice(
    (str.length + 3) % 4,
  );
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

// ---------------------------------------------------------------------------
// Key derivation
// ---------------------------------------------------------------------------

/** Memoized HKDF derivation — computed at most once per SW lifetime. */
let cachedKey: Promise<CryptoKey> | null = null;

function getExtensionId(): string {
  const id = (globalThis as { chrome?: { runtime?: { id?: string } } }).chrome
    ?.runtime?.id;
  return typeof id === 'string' && id.length > 0 ? id : FALLBACK_EXTENSION_ID;
}

/**
 * Read the persisted HKDF salt, generating and storing a fresh 16-byte
 * random value on first use. The salt is base64url-encoded in storage so
 * it round-trips cleanly through `chrome.storage.local`'s JSON layer.
 */
async function getOrCreateSalt(): Promise<Uint8Array> {
  const existing = (await chrome.storage.local.get(SALT_KEY))[SALT_KEY] as
    | string
    | undefined;
  if (typeof existing === 'string' && existing.length > 0) {
    return fromBase64Url(existing);
  }
  const fresh = crypto.getRandomValues(new Uint8Array(SALT_LENGTH_BYTES));
  await chrome.storage.local.set({ [SALT_KEY]: toBase64Url(fresh) });
  return fresh;
}

/**
 * Derive (and memoize) the AES-GCM key used to seal token sets. Key
 * material:
 *
 *   IKM  = UTF-8(chrome.runtime.id)
 *   salt = 16 random bytes persisted in storage.local
 *   info = "pii-detection-extension/token-store/v1"
 *
 * The resulting key is non-extractable (`extractable = false`) so even a
 * rogue page that obtains a reference to the key cannot export it.
 */
async function getKey(): Promise<CryptoKey> {
  if (cachedKey) return cachedKey;
  cachedKey = (async () => {
    const ikm = new TextEncoder().encode(getExtensionId());
    const salt = await getOrCreateSalt();
    const baseKey = await crypto.subtle.importKey(
      'raw',
      ikm,
      'HKDF',
      false,
      ['deriveKey'],
    );
    return crypto.subtle.deriveKey(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        // Cast through `BufferSource` because the DOM lib types infer
        // `Uint8Array<ArrayBufferLike>` from the `ArrayBuffer` ctor while
        // the crypto overloads insist on `Uint8Array<ArrayBuffer>`. Both
        // are the same at runtime; the cast is the standard workaround.
        salt: salt as BufferSource,
        info: new TextEncoder().encode(HKDF_INFO) as BufferSource,
      },
      baseKey,
      { name: 'AES-GCM', length: AES_KEY_LENGTH_BITS },
      false,
      ['encrypt', 'decrypt'],
    );
  })();
  return cachedKey;
}

// ---------------------------------------------------------------------------
// Encryption helpers (exported for testing)
// ---------------------------------------------------------------------------

/**
 * AES-GCM encrypt a UTF-8 string under the given key. A fresh 12-byte IV
 * is generated per call — never reused for the same key, per NIST
 * SP 800-38D requirements.
 */
export async function encryptJson(
  plaintext: string,
  key: CryptoKey,
): Promise<Envelope> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH_BYTES));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: iv as BufferSource },
      key,
      new TextEncoder().encode(plaintext) as BufferSource,
    ),
  );
  return { iv, ciphertext };
}

/**
 * AES-GCM decrypt an {@link Envelope} under the given key. Throws if the
 * authentication tag does not validate or the IV has been tampered with.
 */
export async function decryptJson(
  env: Envelope,
  key: CryptoKey,
): Promise<string> {
  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: env.iv as BufferSource },
    key,
    env.ciphertext as BufferSource,
  );
  return new TextDecoder().decode(plaintext);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Persist the given token set to `chrome.storage.local` under AES-GCM.
 * Overwrites any previously-stored token set.
 */
export async function saveTokens(tokens: TokenSet): Promise<void> {
  const key = await getKey();
  const { iv, ciphertext } = await encryptJson(JSON.stringify(tokens), key);
  const encoded: EncodedEnvelope = {
    iv: toBase64Url(iv),
    ciphertext: toBase64Url(ciphertext),
  };
  await chrome.storage.local.set({ [CIPHERTEXT_KEY]: encoded });
  console.log('[token-store] saveTokens: wrote encrypted envelope, iv.len=', iv.length, 'ct.len=', ciphertext.length);
  // Read back immediately to verify persistence.
  const readback = (await chrome.storage.local.get(CIPHERTEXT_KEY))[CIPHERTEXT_KEY];
  console.log('[token-store] saveTokens: readback immediately after write =', readback ? 'OK' : 'MISSING!');
  const allKeys = Object.keys(await chrome.storage.local.get(null));
  console.log('[token-store] saveTokens: all storage keys after write =', allKeys);
}

/**
 * Load and decrypt the persisted token set, if any. Returns `null` when
 * nothing is stored or when decryption fails (e.g., the salt has been
 * rotated out from under us, or storage was tampered with). Callers
 * should treat `null` as "user is signed out" and route through the PKCE
 * sign-in flow.
 */
export async function loadTokens(): Promise<TokenSet | null> {
  const allKeys = Object.keys(await chrome.storage.local.get(null));
  console.log('[token-store] loadTokens: all storage keys =', allKeys);
  const stored = (await chrome.storage.local.get(CIPHERTEXT_KEY))[
    CIPHERTEXT_KEY
  ] as EncodedEnvelope | undefined;
  if (
    !stored ||
    typeof stored.iv !== 'string' ||
    typeof stored.ciphertext !== 'string'
  ) {
    console.warn('[token-store] loadTokens: nothing in storage', stored);
    return null;
  }
  try {
    const key = await getKey();
    const plaintext = await decryptJson(
      {
        iv: fromBase64Url(stored.iv),
        ciphertext: fromBase64Url(stored.ciphertext),
      },
      key,
    );
    return JSON.parse(plaintext) as TokenSet;
  } catch (err) {
    // Any failure — decrypt, JSON.parse, missing chrome APIs — degrades
    // gracefully to "no tokens stored".
    console.error('[token-store] loadTokens: decrypt/parse failed', err);
    return null;
  }
}

/**
 * Remove the encrypted token set and its salt from storage, and clear
 * the memoized key so subsequent saves will derive a fresh key off a
 * fresh salt. Used by the "Sign Out" flow (Requirement 5.6).
 */
export async function clearTokens(): Promise<void> {
  console.warn('[token-store] clearTokens: removing tokens from storage');
  console.trace('[token-store] clearTokens: called from');
  await chrome.storage.local.remove([CIPHERTEXT_KEY, SALT_KEY]);
  cachedKey = null;
}

// ---------------------------------------------------------------------------
// Test-only hook
// ---------------------------------------------------------------------------

/**
 * Reset the memoized HKDF key. Exported for tests that need to simulate
 * a fresh service-worker lifetime; not part of the public API.
 *
 * @internal
 */
export function __resetKeyCacheForTests(): void {
  cachedKey = null;
}
