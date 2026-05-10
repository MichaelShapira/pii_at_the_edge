/**
 * Build-time configuration, inlined by Vite's `define` from `.env`.
 *
 * MV3 extensions have no runtime env (no `process.env`, no `.env` on
 * disk once packaged), so everything below is read from
 * `import.meta.env.VITE_*` at build time and substituted into the
 * bundle as literal strings. This file is the single source of truth
 * for deployment-specific identifiers — update `.env` (see
 * `.env.example`), rebuild, and the whole extension picks up the new
 * values.
 *
 * Each getter throws a clear error if its env var is missing, so a
 * mis-configured build fails loud on SW startup rather than producing
 * silent 403s against the wrong bucket or an invalid Cognito domain.
 */

import type { CognitoConfig } from '@auth/pkce-client';

// ---------------------------------------------------------------------------
// Env accessor
// ---------------------------------------------------------------------------

/**
 * Read a `VITE_*` env var. `import.meta.env` is typed loosely by Vite;
 * we cast through `Record<string, string | undefined>` for ergonomics.
 */
function env(name: string): string | undefined {
  const bag = (import.meta as unknown as { env?: Record<string, string | undefined> })
    .env;
  const v = bag?.[name];
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function required(name: string): string {
  const v = env(name);
  if (!v) {
    throw new Error(
      `config: missing ${name}. Set it in extension/.env and rebuild (see .env.example).`,
    );
  }
  return v;
}

function optional(name: string): string | undefined {
  return env(name);
}

// ---------------------------------------------------------------------------
// Public config surface
// ---------------------------------------------------------------------------

/** Cognito User Pool + Identity Pool config (required). */
export function cognitoConfig(): CognitoConfig {
  return {
    userPoolDomain: required('VITE_COGNITO_DOMAIN'),
    clientId: required('VITE_COGNITO_CLIENT_ID'),
    identityPoolId: required('VITE_COGNITO_IDENTITY_POOL_ID'),
    userPoolId: required('VITE_COGNITO_USER_POOL_ID'),
    region: required('VITE_AWS_REGION'),
  };
}

/** S3 findings bucket + KMS CMK (required). */
export function s3Config(): { bucket: string; kmsKeyArn: string; region: string } {
  return {
    bucket: required('VITE_S3_BUCKET'),
    kmsKeyArn: required('VITE_KMS_KEY_ARN'),
    region: required('VITE_AWS_REGION'),
  };
}

/**
 * Org scan policy API URL (optional — empty disables policy fetching).
 * Returns `undefined` rather than throwing so the SW can cleanly fall
 * back to DEFAULT_POLICY (manual only).
 */
export function policyApiUrl(): string | undefined {
  return optional('VITE_POLICY_API_URL');
}

/**
 * Model signer API URL. When non-empty, the SW can mint CloudFront
 * signed cookies for the finetuned model's distribution.
 *
 * Output is the API root URL (trailing slash), e.g.
 * `https://abc123.execute-api.us-east-1.amazonaws.com/prod/`.
 * The `sign-cookies` resource is appended at call time.
 */
export function modelSignerApiUrl(): string | undefined {
  return optional('VITE_MODEL_SIGNER_API_URL');
}

/**
 * CloudFront domain for the finetuned model distribution. The extension
 * builds `env.remoteHost = https://<domain>/` and sets signed cookies
 * on this domain. Required alongside {@link modelSignerApiUrl} when the
 * user selects the finetuned model source.
 */
export function modelCloudFrontDomain(): string | undefined {
  return optional('VITE_MODEL_CLOUDFRONT_DOMAIN');
}
