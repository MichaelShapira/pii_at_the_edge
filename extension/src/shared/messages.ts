/**
 * Typed message envelopes exchanged between the service worker (SW), the
 * content script (CS), the popup, and the options page via
 * `chrome.runtime.sendMessage` and `chrome.tabs.sendMessage`.
 *
 * Every message carries a string-literal `type` discriminator so handlers
 * can narrow the union with a single `switch`. Keep this module type-only
 * beyond the `MessageTypes` tuple and the `isExtensionMessage` guard — it
 * is imported from every execution context (SW, CS, popup, options) and
 * must stay free of side effects.
 *
 * Scope note: the guard only validates the `type` field at the trust
 * boundary. Inner field shapes are assumed well-formed once `type` matches,
 * because both ends of every channel are first-party extension code.
 *
 * @see Requirements 1.1, 1.4
 */

import type { Finding } from './finding';

// ---------------------------------------------------------------------------
// Scan triggers
// ---------------------------------------------------------------------------

/**
 * Scan_Trigger sources recognized by the content script. Mirrors the
 * `triggers` keys in `Settings` plus `icon_click`, which is always on.
 */
export type ScanTrigger =
  | 'icon_click'
  | 'enter_key'
  | 'context_menu'
  | 'keyboard_shortcut'
  | 'form_submit';

// ---------------------------------------------------------------------------
// Individual message shapes
// ---------------------------------------------------------------------------

/**
 * Request the content script to run a scan. Sent by the SW (routing from
 * icon_click / context_menu / keyboard_shortcut) or by the CS itself for
 * locally-detected triggers (enter_key / form_submit). The SW coalesces
 * duplicate `ScanRequest`s within a 500 ms window per tab using
 * {@link ScanRequest.timestamp}.
 */
export interface ScanRequest {
  type: 'scan/request';
  trigger: ScanTrigger;
  /** Target tab; omitted when the CS is sending its own trigger. */
  tabId?: number;
  /** CSS selector of the submitted form; only meaningful for `form_submit`. */
  targetFormSelector?: string;
  /** ms epoch captured at trigger time; drives the 500 ms coalescer. */
  timestamp: number;
}

/**
 * CS → SW: findings produced by a completed scan. `partial` is set to `true`
 * when one or more inference chunks failed so the upload pipeline can flag
 * the batch appropriately.
 */
export interface ScanResult {
  type: 'scan/result';
  findings: Finding[];
  pageUrl: string;
  pageTitle: string;
  /** ISO 8601 UTC, matches `Finding.scan_timestamp`. */
  scanTimestamp: string;
  /** `true` if any chunk inference failed during this scan. */
  partial: boolean;
}

/** popup → CS: undo every redaction applied in the current session. */
export interface UndoRequest {
  type: 'redaction/undo';
  tabId: number;
}

/** CS → popup: one-shot ack reporting how many spans were restored. */
export interface UndoResult {
  type: 'redaction/undo-result';
  restoredCount: number;
}

/**
 * SW broadcast: authentication state. Consumed by popup and options to
 * gate gated UI (sign-in vs. sign-out).
 */
export interface AuthStatus {
  type: 'auth/status';
  signedIn: boolean;
  /** Cognito `sub` when `signedIn === true`. */
  userId?: string;
}

/**
 * SW broadcast: upload queue depth. `paused === true` when the queue has
 * reached the 50-file cap and new finalized batches are being dropped per
 * the backpressure policy.
 */
export interface QueueStatus {
  type: 'queue/status';
  size: number;
  /** `true` when the 50-file cap has been reached. */
  paused: boolean;
}

/**
 * Optional CS → SW progress pings during long scans. `pct` is a fraction in
 * `[0, 1]` and may be omitted when the phase does not report granular
 * progress (e.g., a very short `extract` phase).
 */
export interface ScanProgress {
  type: 'scan/progress';
  phase: 'extract' | 'chunk' | 'infer' | 'redact' | 'upload';
  /** Optional 0..1 fraction complete within the current `phase`. */
  pct?: number;
}

/**
 * popup/options → SW: request sign-in via the Cognito Hosted UI. The SW
 * owns the PKCE flow and replies asynchronously with an `auth/status`
 * broadcast.
 */
export interface AuthSignInRequest {
  type: 'auth/signin';
}

/**
 * popup/options → SW: request sign-out (revoke refresh token + clear local
 * token set). The SW replies asynchronously with an `auth/status`
 * broadcast.
 */
export interface AuthSignOutRequest {
  type: 'auth/signout';
}

/**
 * CS → SW: informs the SW that the Privacy_Filter fell back to the WASM
 * backend because WebGPU was unavailable. The SW surfaces a one-time
 * notification per session.
 */
export interface ModelBackendFallback {
  type: 'model/backend-fallback';
  backend: 'wasm';
}

/**
 * CS → SW: a chat message was sent (Enter key in an accumulate-policy tab).
 * The SW appends to the per-tab buffer and flushes when the window expires.
 */
export interface AccumulateText {
  type: 'accumulate/text';
  text: string;
  pageUrl: string;
}

/**
 * Popup → SW: asks the SW to re-broadcast the current auth and queue
 * status. Sent on popup open so the freshly-mounted UI can render real
 * state instead of the optimistic defaults.
 */
export interface StatusRefresh {
  type: 'status/refresh';
}

/**
 * SW broadcast: session-scoped upload counters. Let the popup render a
 * running total so users can see whether findings are actually reaching
 * S3 and how many (if any) are currently stuck in the offline queue.
 *
 * Counters reset when the service worker restarts (MV3 SWs are ephemeral);
 * the `queued` number is always the live offline-queue depth, so the user
 * can distinguish "nothing uploaded this session" from "uploads are
 * stalled and piling up locally".
 */
export interface UploadStatus {
  type: 'upload/status';
  /** Successful S3 puts since this SW started. */
  uploaded: number;
  /** Final-failure S3 puts (pushed to offline queue) since SW start. */
  failed: number;
  /** Live offline-queue depth, mirroring `queue/status.size`. */
  queued: number;
  /** ISO 8601 timestamp of the most recent successful upload, if any. */
  lastUploadAt?: string;
  /** ISO 8601 timestamp of the most recent upload failure, if any. */
  lastFailureAt?: string;
  /** Short human-readable error from the most recent failure, if any. */
  lastFailureMessage?: string;
}

/**
 * popup/options → SW: asks the SW to open the configured test page.
 * The SW fetches `settings.demo.linkMintUrl` with the current ID token as
 * the Authorization header, expects `{ url: string }` back, and opens
 * that URL in a new tab. Replies with a result message so the caller
 * can render an error toast if needed.
 */
export interface DemoOpenRequest {
  type: 'demo/open';
}

/** SW → popup/options: outcome of a `demo/open` request. */
export interface DemoOpenResult {
  type: 'demo/open-result';
  /** True if a new tab was opened. */
  ok: boolean;
  /** Short message the UI can surface on failure. */
  error?: string;
}

/**
 * Offscreen → SW: "before I fetch the fine-tuned model, make sure the
 * CloudFront signed cookies are planted on my target domain."
 *
 * The SW responds by calling the Cognito-authenticated sign-cookies
 * endpoint and setting the returned triple on the CloudFront domain via
 * `chrome.cookies.set`. If signing succeeds, the response includes the
 * domain + expiry so the offscreen doc can build `env.remoteHost`.
 */
export interface ModelPrepareRequest {
  type: 'model/prepare';
  /** Cookie TTL in seconds. Server clamps to [60, 86400]. */
  ttlSeconds?: number;
}

export interface ModelPrepareResult {
  type: 'model/prepare-result';
  ok: boolean;
  /** CloudFront distribution domain (e.g. `d123abc.cloudfront.net`). */
  domain?: string;
  /** Epoch seconds when the cookies expire. */
  expires?: number;
  /** Error message on failure. */
  error?: string;
}

/**
 * Options page → SW: "test the fine-tuned model connectivity end-to-end
 * and send back a step-by-step report." The SW walks through:
 *
 *   1. Config — are the build-time env vars present?
 *   2. Auth   — do we have a valid Cognito ID token?
 *   3. Signer — does the signer API return cookies?
 *   4. Plant  — can we plant cookies on the CloudFront domain?
 *   5. Edge   — can we HEAD a known object on CloudFront with credentials?
 *   6. Fetch  — does the object body look like a real model config?
 *
 * Each step produces a boolean + a short human-readable message.
 */
export interface ModelTestConnectivityRequest {
  type: 'model/test-connectivity';
}

export interface ModelConnectivityStep {
  /** Short label rendered by the options page (e.g. "Cognito ID token"). */
  name: string;
  ok: boolean;
  /** Short message — on success, a confirmation; on failure, the reason. */
  message: string;
  /** Milliseconds this step took. Helps spot slow hops. */
  durationMs?: number;
}

export interface ModelTestConnectivityResult {
  type: 'model/test-connectivity-result';
  ok: boolean;
  steps: ModelConnectivityStep[];
  /** CloudFront domain the test ran against (if known). */
  domain?: string;
}

/**
 * Offscreen → SW: give me the current user settings.
 *
 * Offscreen documents cannot reliably read `chrome.storage` (we observed
 * `storage.local.get(null)` returning an empty object in the offscreen
 * while the SW sees 6 keys including `settings`), so settings have to
 * travel through a message round-trip. The SW reads `loadSettings()` and
 * responds with the parsed value.
 */
export interface SettingsGetRequest {
  type: 'settings/get';
}

export interface SettingsGetResult {
  type: 'settings/get-result';
  ok: boolean;
  /** The parsed settings when `ok === true`. */
  settings?: unknown;
  error?: string;
}

// ---------------------------------------------------------------------------
// Discriminated union
// ---------------------------------------------------------------------------

/**
 * Closed discriminated union of every first-party extension message. Add
 * new message kinds here AND to {@link MessageTypes} so the exhaustiveness
 * check in {@link isExtensionMessage} stays in sync.
 */
export type ExtensionMessage =
  | ScanRequest
  | ScanResult
  | UndoRequest
  | UndoResult
  | AuthStatus
  | QueueStatus
  | ScanProgress
  | AuthSignInRequest
  | AuthSignOutRequest
  | ModelBackendFallback
  | StatusRefresh
  | UploadStatus
  | AccumulateText
  | DemoOpenRequest
  | DemoOpenResult
  | ModelPrepareRequest
  | ModelPrepareResult
  | ModelTestConnectivityRequest
  | ModelTestConnectivityResult
  | SettingsGetRequest
  | SettingsGetResult;

/**
 * Readonly tuple of every known discriminator string, in the same order as
 * the {@link ExtensionMessage} union. Useful for test coverage assertions
 * and for the boundary check in {@link isExtensionMessage}.
 */
export const MessageTypes = [
  'scan/request',
  'scan/result',
  'redaction/undo',
  'redaction/undo-result',
  'auth/status',
  'queue/status',
  'scan/progress',
  'auth/signin',
  'auth/signout',
  'model/backend-fallback',
  'status/refresh',
  'upload/status',
  'accumulate/text',
  'demo/open',
  'demo/open-result',
  'model/prepare',
  'model/prepare-result',
  'model/test-connectivity',
  'model/test-connectivity-result',
  'settings/get',
  'settings/get-result',
] as const satisfies readonly ExtensionMessage['type'][];

/** Union of all known discriminator strings. */
export type MessageType = (typeof MessageTypes)[number];

/**
 * Boundary guard: narrows an arbitrary `chrome.runtime` payload to
 * {@link ExtensionMessage} by verifying it is an object with a `type`
 * string matching one of the known discriminators.
 *
 * Inner field shapes are trusted once `type` matches — this is sufficient
 * because both endpoints of every channel are first-party extension code
 * and we only need to reject obviously malformed payloads (e.g., a stray
 * external website's `window.postMessage` rebroadcast).
 */
export function isExtensionMessage(x: unknown): x is ExtensionMessage {
  if (typeof x !== 'object' || x === null) return false;
  const t = (x as { type?: unknown }).type;
  if (typeof t !== 'string') return false;
  return (MessageTypes as readonly string[]).includes(t);
}
