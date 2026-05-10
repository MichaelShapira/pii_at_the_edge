/**
 * Integration test — Auth happy path (Task 24.1).
 *
 * End-to-end exercise of the PKCE sign-in flow without touching Chrome or
 * the network:
 *
 *   1. `launchWebAuthFlow` is faked to return a redirect URL carrying an
 *      authorization code.
 *   2. `fetch` is faked to respond to `/oauth2/token` with a hand-crafted
 *      JWT (alg:"none", single claim `sub=test-sub-123`), a refresh token,
 *      and a 1-hour expiry.
 *   3. `chrome.storage.local` is a Map-backed mock — we verify the
 *      encrypted token envelope actually lands under
 *      `token-store:encrypted`.
 *   4. The Cognito Identity client is faked via
 *      `PkceAuthClientDeps.cognitoIdentityClient` so `getAwsCreds()` can
 *      surface temporary credentials without hitting AWS.
 *
 * Requirements validated: 5.1 (PKCE sign-in), 5.2 (tokens encrypted at
 * rest), 5.5 (Identity Pool credentials surfaced to the uploader).
 */

import { beforeEach, describe, expect, test, vi } from 'vitest';

import { PkceAuthClient, type CognitoConfig } from '@auth/pkce-client';
import {
  __resetKeyCacheForTests,
  loadTokens,
} from '@auth/token-store';

// ---------------------------------------------------------------------------
// chrome.storage.local mock (Map-backed)
// ---------------------------------------------------------------------------

interface Area {
  get(keys: string | string[]): Promise<Record<string, unknown>>;
  set(obj: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
  __store: Map<string, unknown>;
}

function makeArea(): Area {
  const store = new Map<string, unknown>();
  return {
    __store: store,
    async get(keys) {
      const ks = Array.isArray(keys) ? keys : [keys];
      const out: Record<string, unknown> = {};
      for (const k of ks) if (store.has(k)) out[k] = store.get(k);
      return out;
    },
    async set(obj) {
      for (const [k, v] of Object.entries(obj)) store.set(k, v);
    },
    async remove(keys) {
      const ks = Array.isArray(keys) ? keys : [keys];
      for (const k of ks) store.delete(k);
    },
  };
}

let localArea: Area;

// ---------------------------------------------------------------------------
// base64url + JWT helpers
// ---------------------------------------------------------------------------

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlJson(obj: unknown): string {
  return toBase64Url(new TextEncoder().encode(JSON.stringify(obj)));
}

/** Hand-rolled unsigned JWT: header.payload.  (signature verification is NOT performed.) */
function makeJwt(sub: string): string {
  const header = b64urlJson({ alg: 'none', typ: 'JWT' });
  const payload = b64urlJson({ sub, iss: 'test', aud: 'test' });
  return `${header}.${payload}.`;
}

// ---------------------------------------------------------------------------
// Fake Cognito Identity client
// ---------------------------------------------------------------------------

class FakeCognitoIdentityClient {
  public readonly sentCommands: unknown[] = [];
  async send(cmd: { constructor: { name: string } }): Promise<unknown> {
    this.sentCommands.push(cmd);
    if (cmd.constructor.name === 'GetIdCommand') {
      return { IdentityId: 'id-1' };
    }
    if (cmd.constructor.name === 'GetCredentialsForIdentityCommand') {
      return {
        Credentials: {
          AccessKeyId: 'AKIA_TEST',
          SecretKey: 'secret',
          SessionToken: 'session',
          Expiration: new Date(Date.now() + 3_600_000),
        },
      };
    }
    throw new Error(`unexpected command: ${cmd.constructor.name}`);
  }
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const cfg: CognitoConfig = {
  userPoolDomain: 'auth.example.com',
  clientId: 'client-id-123',
  identityPoolId: 'us-east-1:pool-1',
  region: 'us-east-1',
  userPoolId: 'us-east-1_POOL',
};

const TEST_SUB = 'test-sub-123';
const REDIRECT_URI = 'https://abc123.chromiumapp.org/';

beforeEach(() => {
  vi.unstubAllGlobals();
  localArea = makeArea();
  vi.stubGlobal('chrome', {
    storage: { local: localArea },
    runtime: { id: 'test-extension-id', lastError: undefined },
  });
  __resetKeyCacheForTests();
});

// ---------------------------------------------------------------------------
// Test
// ---------------------------------------------------------------------------

describe('Integration: auth happy path (Task 24.1)', () => {
  test('signIn encrypts tokens; getAwsCreds surfaces Identity Pool creds', async () => {
    // launchWebAuthFlow: return a redirect URL carrying the authorization code.
    const launchWebAuthFlow = vi.fn(
      (
        _details: chrome.identity.WebAuthFlowOptions,
        cb: (url?: string) => void,
      ) => {
        cb(`${REDIRECT_URI}?code=abc`);
      },
    ) as unknown as typeof chrome.identity.launchWebAuthFlow;

    // fetch: respond to /oauth2/token with id_token (hand-rolled JWT),
    // refresh_token, and expires_in.
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/oauth2/token')) {
        return new Response(
          JSON.stringify({
            id_token: makeJwt(TEST_SUB),
            access_token: 'access-tok',
            refresh_token: 'refresh-tok',
            expires_in: 3600,
            token_type: 'Bearer',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('', { status: 404 });
    }) as unknown as typeof fetch;

    const fakeIdentity = new FakeCognitoIdentityClient();

    const client = new PkceAuthClient(cfg, {
      fetch: fetchImpl,
      launchWebAuthFlow,
      getRedirectURL: () => REDIRECT_URI,
      now: () => 1_700_000_000_000,
      cognitoIdentityClient: () =>
        fakeIdentity as unknown as import('@aws-sdk/client-cognito-identity').CognitoIdentityClient,
    });

    // --- signIn (Req 5.1) ------------------------------------------------
    const result = await client.signIn();
    expect(result.userId).toBe(TEST_SUB);
    expect(result.tokens.idToken).toMatch(/^[^.]+\.[^.]+\.$/);
    expect(result.tokens.refreshToken).toBe('refresh-tok');

    // /oauth2/token was hit exactly once during sign-in.
    const tokenCalls = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock
      .calls.length;
    expect(tokenCalls).toBe(1);

    // --- Tokens encrypted at rest (Req 5.2) ------------------------------
    // Ciphertext is persisted (not a plaintext JSON blob).
    const stored = localArea.__store.get('token-store:encrypted') as
      | { iv: string; ciphertext: string }
      | undefined;
    expect(stored).toBeDefined();
    expect(typeof stored?.iv).toBe('string');
    expect(typeof stored?.ciphertext).toBe('string');
    // The ciphertext string MUST NOT contain the refresh token verbatim.
    expect(stored?.ciphertext.includes('refresh-tok')).toBe(false);
    // A salt was minted on first use.
    expect(localArea.__store.has('token-store:salt')).toBe(true);

    // Round-trip via the public API decrypts back to the same token set.
    const loaded = await loadTokens();
    expect(loaded).not.toBeNull();
    expect(loaded?.refreshToken).toBe('refresh-tok');

    // --- getAwsCreds (Req 5.5) -------------------------------------------
    const creds = await client.getAwsCreds();
    expect(creds).not.toBeNull();
    expect(creds?.accessKeyId).toBe('AKIA_TEST');
    expect(creds?.secretAccessKey).toBe('secret');
    expect(creds?.sessionToken).toBe('session');
    expect(creds?.expiration).toBeInstanceOf(Date);
    // identityId is the Identity Pool identity ID — used as the S3 partition.
    expect(creds?.identityId).toBe('id-1');

    // Identity client received GetId then GetCredentialsForIdentity.
    expect(fakeIdentity.sentCommands).toHaveLength(2);
    expect(
      (fakeIdentity.sentCommands[0] as { constructor: { name: string } })
        .constructor.name,
    ).toBe('GetIdCommand');
    expect(
      (fakeIdentity.sentCommands[1] as { constructor: { name: string } })
        .constructor.name,
    ).toBe('GetCredentialsForIdentityCommand');
  });
});
