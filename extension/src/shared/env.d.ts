/**
 * Type declarations for build-time env vars exposed via `import.meta.env`.
 * Keep in sync with `.env.example` and `shared/config.ts`.
 */

/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_COGNITO_DOMAIN: string;
  readonly VITE_COGNITO_CLIENT_ID: string;
  readonly VITE_COGNITO_IDENTITY_POOL_ID: string;
  readonly VITE_COGNITO_USER_POOL_ID: string;
  readonly VITE_AWS_REGION: string;
  readonly VITE_S3_BUCKET: string;
  readonly VITE_KMS_KEY_ARN: string;
  readonly VITE_POLICY_API_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
