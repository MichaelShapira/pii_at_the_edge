/**
 * Model signer helper — mints CloudFront signed cookies from the
 * extension's signer API and plants them on the CloudFront domain via
 * `chrome.cookies.set`. After this, Transformers.js `fetch()` calls from
 * the offscreen document pick the cookies up automatically (the fetch
 * uses `credentials: 'include'` and the extension has `host_permissions`
 * for `https://*.cloudfront.net/*`).
 *
 * Cookie lifetime: ~1 hour by default. The extension can re-mint on demand
 * by calling {@link prepareSignedCookies} again; CloudFront accepts
 * whichever cookie triple is presented, so refreshing is transparent.
 *
 * This module has no UI surface — it's called by the SW in response to
 * an offscreen "model/prepare-cookies" message right before model load.
 */

const COOKIE_NAMES = [
  'CloudFront-Policy',
  'CloudFront-Signature',
  'CloudFront-Key-Pair-Id',
] as const;

export interface SignedCookiesResult {
  /** CloudFront distribution domain the cookies apply to. */
  readonly domain: string;
  /** Epoch seconds when the cookies expire. */
  readonly expires: number;
  /** The wildcard resource the policy covers. Informational only. */
  readonly resource: string;
}

/**
 * Fetch signed cookies from the signer API and plant them on the
 * CloudFront domain so cross-origin fetches from the offscreen document
 * carry them automatically.
 *
 * @param apiUrl Base URL of the signer API (e.g.
 *   `https://abc.execute-api.us-east-1.amazonaws.com/prod/`).
 * @param idToken Cognito ID token used as the `Authorization` header.
 * @param ttlSeconds Cookie TTL, bounded server-side to [60s, 24h].
 * @returns The domain + expiry info so callers can schedule a refresh.
 */
export async function prepareSignedCookies(
  apiUrl: string,
  idToken: string,
  ttlSeconds: number = 3600,
): Promise<SignedCookiesResult> {
  const url = new URL('sign-cookies', apiUrl);
  url.searchParams.set('ttlSeconds', String(ttlSeconds));

  const res = await fetch(url.toString(), {
    method: 'GET',
    headers: { Authorization: idToken },
  });
  if (!res.ok) {
    throw new Error(
      `sign-cookies returned ${res.status}: ${await safeText(res)}`,
    );
  }
  const body = (await res.json()) as {
    domain: string;
    expires: number;
    resource: string;
    cookies: Record<string, string>;
  };

  // Sanity-check that the server returned the triple we expect.
  for (const name of COOKIE_NAMES) {
    if (typeof body.cookies?.[name] !== 'string' || body.cookies[name].length === 0) {
      throw new Error(`sign-cookies response missing cookie ${name}`);
    }
  }

  // Plant each cookie on the CloudFront domain. `chrome.cookies.set`
  // requires a full URL even though the cookie is scoped by domain+path,
  // so we build an https URL targeting the distribution root.
  const cookieUrl = `https://${body.domain}/`;
  const expirationSec = body.expires;

  await Promise.all(
    COOKIE_NAMES.map((name) =>
      chrome.cookies.set({
        url: cookieUrl,
        name,
        value: body.cookies[name] as string,
        domain: body.domain,
        path: '/',
        secure: true,
        httpOnly: false,        // JS in the extension does NOT read them,
        sameSite: 'no_restriction', // but credentialed cross-origin fetch needs None.
        expirationDate: expirationSec,
      }),
    ),
  );

  return {
    domain: body.domain,
    expires: body.expires,
    resource: body.resource,
  };
}

/**
 * Clear any signed cookies this extension previously planted. Useful on
 * sign-out to avoid the next user inheriting cached access.
 */
export async function clearSignedCookies(domain: string): Promise<void> {
  const cookieUrl = `https://${domain}/`;
  await Promise.all(
    COOKIE_NAMES.map((name) =>
      chrome.cookies.remove({ url: cookieUrl, name }),
    ),
  );
}

async function safeText(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return '(unreadable response body)';
  }
}
