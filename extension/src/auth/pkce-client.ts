/**
 * PKCE-based OAuth 2.0 Authorization Code client for the Cognito Hosted UI,
 * plus a Cognito Identity Pool bridge that surfaces temporary AWS credentials
 * to the Upload_Service.
 *
 * Flow (Requirement 5.1):
 *
 *   1. Generate a cryptographically random `code_verifier` (32 bytes → base64url).
 *   2. Derive the S256 `code_challenge = base64url(SHA-256(code_verifier))`.
 *   3. Launch the Cognito Hosted UI via `chrome.identity.launchWebAuthFlow`
 *      with the challenge embedded in the `/oauth2/authorize` URL.
 *   4. Parse the `code` query parameter from the redirect URL.
 *   5. Exchange the code + verifier at `/oauth2/token` for an ID, access,
 *      and refresh token.
 *   6. Persist the encrypted tokens through {@link saveTokens} (Req 5.2).
 *
 * {@link refreshIfStale} uses {@link isStale} to decide whether a persisted
 * token set needs a `grant_type=refresh_token` exchange (Req 5.3). A 4xx
 * response from Cognito is treated as "refresh token revoked" and clears
 * the local token set so the popup can prompt re-auth (Req 5.4).
 *
 * {@link signOut} revokes the stored refresh token at `/oauth2/revoke` and
 * clears local state (Req 5.6). Network errors from `/oauth2/revoke` are
 * swallowed because the local clear MUST still happen.
 *
 * {@link getAwsCreds} trades a fresh ID token for temporary AWS credentials
 * via `GetId` + `GetCredentialsForIdentity` (Req 5.5).
 *
 * All I/O dependencies (`fetch`, the `chrome.identity` functions, `Date.now`)
 * are injectable through {@link PkceAuthClientDeps}, which keeps the class
 * unit-testable without a full browser.
 */

import {
  CognitoIdentityClient,
  GetCredentialsForIdentityCommand,
  GetIdCommand,
} from '@aws-sdk/client-cognito-identity';

import { isStale } from './staleness.js';
import {
  type TokenSet,
  clearTokens,
  loadTokens,
  saveTokens,
} from './token-store.js';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** Static configuration for a Cognito User Pool + Identity Pool. */
export interface CognitoConfig {
  /** Cognito Hosted UI domain, e.g. `auth.us-east-1.amazoncognito.com`. */
  userPoolDomain: string;
  /** Cognito User Pool app client id (PKCE, no client secret). */
  clientId: string;
  /** Cognito Identity Pool id, e.g. `us-east-1:abcd-...`. */
  identityPoolId: string;
  /** AWS region hosting the User Pool and Identity Pool. */
  region: string;
  /** Cognito User Pool id used as the OIDC provider key for Identity Pool logins. */
  userPoolId: string;
  /** OAuth scopes; defaults to `openid email profile`. */
  scopes?: string[];
}

/** Result of a successful sign-in. */
export interface SignInResult {
  /** Cognito `sub` claim extracted from the ID token. */
  userId: string;
  tokens: TokenSet;
}

/** Temporary AWS credentials issued by the Cognito Identity Pool. */
export interface AwsCreds {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  expiration: Date;
  /**
   * Cognito Identity Pool identity ID (e.g., `us-east-1:<uuid>`). This
   * is the value `cognito-identity.amazonaws.com:sub` resolves to in the
   * assumed-role session, so S3 keys must use it as the `user_id=`
   * partition for the authenticated role's IAM policy to allow the PUT.
   */
  identityId: string;
}

/**
 * Optional dependency overrides. All fields default to the browser/MV3
 * globals. Tests inject fakes to exercise the flow without Chrome.
 */
export interface PkceAuthClientDeps {
  fetch?: typeof fetch;
  launchWebAuthFlow?: typeof chrome.identity.launchWebAuthFlow;
  getRedirectURL?: () => string;
  now?: () => number;
  /** Factory for the Cognito Identity client; primarily a test seam. */
  cognitoIdentityClient?: (region: string) => CognitoIdentityClient;
}

// ---------------------------------------------------------------------------
// Defaults
// ---------------------------------------------------------------------------

const DEFAULT_SCOPES = ['openid', 'email', 'profile'];

// ---------------------------------------------------------------------------
// Base64url helpers (duplicated from token-store to keep this module
// self-contained; both copies follow RFC 4648 §5 with no padding).
// ---------------------------------------------------------------------------

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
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
// PKCE helpers (exported for direct unit testing)
// ---------------------------------------------------------------------------

/** Generate a 32-byte random `code_verifier` encoded as base64url (RFC 7636 §4.1). */
export function generateCodeVerifier(): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
}

/** Derive the S256 `code_challenge` from a verifier (RFC 7636 §4.2). */
export async function codeChallengeFromVerifier(
  verifier: string,
): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(verifier) as BufferSource,
  );
  return toBase64Url(new Uint8Array(digest));
}

/**
 * Decode the JWT payload without signature verification. Safe here because
 * the ID token is always delivered over TLS from the Cognito token endpoint
 * we just POSTed to — we're only pulling out the `sub` claim so the caller
 * can key S3 partitions by user.
 */
function decodeJwtPayload(jwt: string): Record<string, unknown> {
  const parts = jwt.split('.');
  if (parts.length < 2 || !parts[1]) {
    throw new Error('pkce-client: malformed JWT');
  }
  const json = new TextDecoder().decode(fromBase64Url(parts[1]));
  return JSON.parse(json) as Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// PkceAuthClient
// ---------------------------------------------------------------------------

export class PkceAuthClient {
  private readonly fetchImpl: typeof fetch;
  private readonly launchWebAuthFlow: typeof chrome.identity.launchWebAuthFlow;
  private readonly getRedirectURL: () => string;
  private readonly now: () => number;
  private readonly makeCognitoIdentityClient: (
    region: string,
  ) => CognitoIdentityClient;

  constructor(
    private readonly cfg: CognitoConfig,
    deps: PkceAuthClientDeps = {},
  ) {
    this.fetchImpl = deps.fetch ?? globalThis.fetch.bind(globalThis);
    this.launchWebAuthFlow =
      deps.launchWebAuthFlow ?? requireChromeIdentity().launchWebAuthFlow;
    this.getRedirectURL =
      deps.getRedirectURL ??
      (() => requireChromeIdentity().getRedirectURL());
    this.now = deps.now ?? (() => Date.now());
    this.makeCognitoIdentityClient =
      deps.cognitoIdentityClient ??
      ((region) => new CognitoIdentityClient({ region }));
  }

  // -------------------------------------------------------------------------
  // signIn (Req 5.1)
  // -------------------------------------------------------------------------

  async signIn(): Promise<SignInResult> {
    const verifier = generateCodeVerifier();
    const challenge = await codeChallengeFromVerifier(verifier);
    const redirectUri = this.getRedirectURL();
    const scopes = (this.cfg.scopes ?? DEFAULT_SCOPES).join(' ');

    const authorizeUrl =
      `https://${this.cfg.userPoolDomain}/oauth2/authorize` +
      `?response_type=code` +
      `&client_id=${encodeURIComponent(this.cfg.clientId)}` +
      `&redirect_uri=${encodeURIComponent(redirectUri)}` +
      `&scope=${encodeURIComponent(scopes)}` +
      `&code_challenge=${encodeURIComponent(challenge)}` +
      `&code_challenge_method=S256`;

    const redirectedTo = await new Promise<string>((resolve, reject) => {
      this.launchWebAuthFlow({ url: authorizeUrl, interactive: true }, (url) => {
        const err = chrome.runtime?.lastError;
        if (err || !url) {
          reject(new Error(err?.message ?? 'launchWebAuthFlow: no redirect URL'));
          return;
        }
        resolve(url);
      });
    });

    const code = new URL(redirectedTo).searchParams.get('code');
    if (!code) {
      throw new Error('pkce-client: redirect URL missing authorization code');
    }

    const tokens = await this.exchangeCodeForTokens(code, verifier, redirectUri);
    await saveTokens(tokens);

    const payload = decodeJwtPayload(tokens.idToken);
    // Prefer the human-readable `cognito:username` claim (e.g. "michshap")
    // over the opaque `sub` UUID when surfacing the identity to the UI.
    // Both are stable per user, so using the username is purely a display
    // improvement — admins can still look it up by either in Cognito.
    const username = payload['cognito:username'];
    if (typeof username === 'string' && username.length > 0) {
      return { userId: username, tokens };
    }
    const sub = payload['sub'];
    if (typeof sub !== 'string' || sub.length === 0) {
      throw new Error('pkce-client: ID token missing `cognito:username` and `sub` claims');
    }
    return { userId: sub, tokens };
  }

  // -------------------------------------------------------------------------
  // refreshIfStale (Req 5.3, 5.4)
  // -------------------------------------------------------------------------

  async refreshIfStale(): Promise<TokenSet | null> {
    const current = await loadTokens();
    if (!current) return null;
    if (!isStale(this.now(), current.expiresAt)) return current;

    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: this.cfg.clientId,
      refresh_token: current.refreshToken,
    });
    const res = await this.fetchImpl(
      `https://${this.cfg.userPoolDomain}/oauth2/token`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
      },
    );

    if (res.status === 400 || res.status === 401) {
      await clearTokens();
      return null;
    }
    if (!res.ok) {
      throw new Error(`pkce-client: refresh failed with status ${res.status}`);
    }

    const json = (await res.json()) as TokenResponse;
    // Refresh responses typically do NOT include a new refresh_token —
    // reuse the existing one so the user stays signed in across refreshes.
    const refreshed: TokenSet = {
      idToken: json.id_token,
      refreshToken: json.refresh_token ?? current.refreshToken,
      expiresAt: this.now() + json.expires_in * 1000,
    };
    await saveTokens(refreshed);
    return refreshed;
  }

  // -------------------------------------------------------------------------
  // signOut (Req 5.6)
  // -------------------------------------------------------------------------

  async signOut(): Promise<void> {
    const current = await loadTokens();
    if (current) {
      try {
        await this.fetchImpl(
          `https://${this.cfg.userPoolDomain}/oauth2/revoke`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
              token: current.refreshToken,
              client_id: this.cfg.clientId,
            }),
          },
        );
      } catch {
        // Local clear must still succeed even if revocation is unreachable.
      }
    }
    await clearTokens();
  }

  // -------------------------------------------------------------------------
  // getAwsCreds (Req 5.5)
  // -------------------------------------------------------------------------

  async getAwsCreds(): Promise<AwsCreds | null> {
    const tokens = await this.refreshIfStale();
    if (!tokens) return null;

    const providerKey = `cognito-idp.${this.cfg.region}.amazonaws.com/${this.cfg.userPoolId}`;
    const logins = { [providerKey]: tokens.idToken };
    const client = this.makeCognitoIdentityClient(this.cfg.region);

    const { IdentityId } = await client.send(
      new GetIdCommand({ IdentityPoolId: this.cfg.identityPoolId, Logins: logins }),
    );
    if (!IdentityId) return null;

    const { Credentials } = await client.send(
      new GetCredentialsForIdentityCommand({ IdentityId, Logins: logins }),
    );
    if (
      !Credentials ||
      !Credentials.AccessKeyId ||
      !Credentials.SecretKey ||
      !Credentials.SessionToken ||
      !Credentials.Expiration
    ) {
      return null;
    }

    return {
      accessKeyId: Credentials.AccessKeyId,
      secretAccessKey: Credentials.SecretKey,
      sessionToken: Credentials.SessionToken,
      expiration: Credentials.Expiration,
      identityId: IdentityId,
    };
  }

  // -------------------------------------------------------------------------
  // Internal: code → tokens
  // -------------------------------------------------------------------------

  private async exchangeCodeForTokens(
    code: string,
    verifier: string,
    redirectUri: string,
  ): Promise<TokenSet> {
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: this.cfg.clientId,
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    });
    const res = await this.fetchImpl(
      `https://${this.cfg.userPoolDomain}/oauth2/token`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
      },
    );
    if (!res.ok) {
      throw new Error(`pkce-client: token exchange failed with status ${res.status}`);
    }
    const json = (await res.json()) as TokenResponse;
    if (!json.id_token || !json.refresh_token) {
      throw new Error('pkce-client: token response missing id_token/refresh_token');
    }
    return {
      idToken: json.id_token,
      refreshToken: json.refresh_token,
      expiresAt: this.now() + json.expires_in * 1000,
    };
  }
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** Shape of the `/oauth2/token` response used by Cognito. */
interface TokenResponse {
  id_token: string;
  access_token?: string;
  refresh_token?: string;
  expires_in: number;
  token_type?: string;
}

/**
 * Return `chrome.identity` if available, otherwise throw a clear error.
 * Guard so unit tests that instantiate the class without injecting
 * `launchWebAuthFlow`/`getRedirectURL` get an actionable message instead
 * of a cryptic `undefined` deref.
 */
function requireChromeIdentity(): typeof chrome.identity {
  const c = (globalThis as { chrome?: typeof chrome }).chrome;
  if (!c?.identity) {
    throw new Error(
      'pkce-client: chrome.identity unavailable; inject `launchWebAuthFlow` and `getRedirectURL` via PkceAuthClientDeps',
    );
  }
  return c.identity;
}
