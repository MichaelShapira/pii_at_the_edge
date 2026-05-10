/**
 * MV3 background service worker — orchestration layer for the extension.
 *
 * Owns the moving parts that span multiple execution contexts:
 *   - Scan dispatch: receives `scan/request` from popup / content script /
 *     context menu / keyboard command, coalesces duplicate triggers within
 *     a 500 ms window per tab, and forwards a single representative
 *     request to the active tab's content script.
 *   - Result collection: on `scan/result` from the CS, writes Parquet,
 *     builds the partition key, fetches Cognito-Identity-Pool AWS creds,
 *     and either uploads to S3 or enqueues for later drain.
 *   - Auth: runs the PKCE flow on demand and broadcasts `auth/status`.
 *   - Notifications: queue-full, WASM fallback, and upload failures.
 *   - Context menu + keyboard command registration.
 *   - Drain-on-startup for the offline queue.
 *
 * Everything else (model, redaction, DOM work, token crypto, retry/backoff,
 * Parquet serialization, partition format) lives in the modules this file
 * wires together — see the matching task numbers in tasks.md.
 *
 * Requirements: 1.1, 1.3, 1.4, 4.5, 6.3, 6.5, 6.6, 12.5, 14.1, 14.5, 14.6.
 */

// Service workers have no `window` or `document`. Vite's modulepreload
// polyfill (emitted into every chunk's boilerplate) references both in
// its fallback error path; shim them so a failed preload in the SW
// doesn't crash `writeFindings` or any other dynamic `import()` path.
// These stubs are no-ops; they only exist to prevent ReferenceError.
const sw = self as unknown as {
  window?: unknown;
  document?: unknown;
  DOMParser?: unknown;
  Node?: unknown;
};
if (typeof sw.window === 'undefined') {
  sw.window = self;
}
if (typeof sw.document === 'undefined') {
  sw.document = {
    // Methods touched by the modulepreload polyfill.
    getElementsByTagName: () => [],
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: () => ({
      rel: '',
      as: '',
      href: '',
      crossOrigin: '',
      addEventListener: () => {},
      setAttribute: () => {},
    }),
    head: { appendChild: () => {} },
  };
}

// AWS SDK's XmlShapeDeserializer references Node.ELEMENT_NODE / TEXT_NODE
// constants on the global `Node` interface (inherited from DOM). Service
// workers don't have `Node`, so we provide the minimal constant surface
// the SDK reads. Values mirror the HTML spec.
if (typeof sw.Node === 'undefined') {
  sw.Node = {
    ELEMENT_NODE: 1,
    TEXT_NODE: 3,
    CDATA_SECTION_NODE: 4,
    COMMENT_NODE: 8,
    DOCUMENT_NODE: 9,
    DOCUMENT_FRAGMENT_NODE: 11,
  };
}

// Service workers don't have DOMParser, but the AWS SDK's XML-based
// protocols (S3 uses REST-XML for errors) call `new DOMParser()` to parse
// error responses. Without a shim, an S3 400/403 crashes the SDK with
// "DOMParser is not defined" instead of surfacing the actual error.
//
// We install a minimal, SW-safe shim: parse XML by walking a tiny
// hand-rolled parser and return a DOM-ish tree the SDK's `XmlShapeDeserializer`
// can traverse. Only a small subset of DOM is exercised — tag names,
// attributes, text content, children — which the shim covers.
if (typeof sw.DOMParser === 'undefined') {
  sw.DOMParser = class {
    parseFromString(input: string, _mime: string): unknown {
      return parseXmlToDom(input);
    }
  };
}

/**
 * Minimal XML parser used to shim `DOMParser` in service worker contexts.
 *
 * The AWS SDK's XML shape deserializer only touches a small subset of the
 * DOM API: `documentElement`, `getElementsByTagName('parsererror')`,
 * `nodeType`, `nodeName`, `textContent`, `attributes`, `childNodes`. This
 * shim produces node objects that cover those accessors using a simple
 * recursive-descent parser.
 *
 * Not intended to be a general-purpose XML parser — it handles the error
 * envelopes S3 returns (e.g., `<Error><Code>AccessDenied</Code>...</Error>`)
 * and nothing more.
 */
function parseXmlToDom(input: string): unknown {
  // Strip the XML declaration so the root finder can treat the first `<`
  // as the document element.
  const src = input.replace(/^\s*<\?xml[^?]*\?>\s*/, '');

  // Bare-bones tokenizer: we scan forward, emitting open/close/text events.
  const ELEMENT_NODE = 1;
  const TEXT_NODE = 3;

  interface ShimNode {
    nodeType: number;
    nodeName: string;
    textContent: string;
    attributes: Array<{ name: string; value: string }>;
    childNodes: ShimNode[];
    getElementsByTagName(name: string): ShimNode[];
  }

  const makeNode = (name: string): ShimNode => {
    const node: ShimNode = {
      nodeType: name === '#text' ? TEXT_NODE : ELEMENT_NODE,
      nodeName: name,
      textContent: '',
      attributes: [],
      childNodes: [],
      getElementsByTagName(tag: string): ShimNode[] {
        const out: ShimNode[] = [];
        const walk = (n: ShimNode): void => {
          for (const c of n.childNodes) {
            if (c.nodeType === ELEMENT_NODE && (tag === '*' || c.nodeName === tag)) {
              out.push(c);
            }
            walk(c);
          }
        };
        walk(node);
        return out;
      },
    };
    return node;
  };

  const decodeEntities = (s: string): string =>
    s
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&amp;/g, '&');

  const root = makeNode('#document');
  const stack: ShimNode[] = [root];
  let i = 0;
  while (i < src.length) {
    if (src[i] !== '<') {
      // Text node — consume up to the next `<`.
      const next = src.indexOf('<', i);
      const end = next === -1 ? src.length : next;
      const raw = src.slice(i, end);
      const text = decodeEntities(raw);
      if (text.trim().length > 0 && stack.length > 0) {
        const parent = stack[stack.length - 1]!;
        const textNode = makeNode('#text');
        textNode.textContent = text;
        parent.childNodes.push(textNode);
        parent.textContent += text;
      }
      i = end;
      continue;
    }
    // A tag starts here.
    if (src.startsWith('<!--', i)) {
      const end = src.indexOf('-->', i + 4);
      i = end === -1 ? src.length : end + 3;
      continue;
    }
    if (src.startsWith('<![CDATA[', i)) {
      const end = src.indexOf(']]>', i + 9);
      const raw = end === -1 ? src.slice(i + 9) : src.slice(i + 9, end);
      if (stack.length > 0) {
        const parent = stack[stack.length - 1]!;
        const textNode = makeNode('#text');
        textNode.textContent = raw;
        parent.childNodes.push(textNode);
        parent.textContent += raw;
      }
      i = end === -1 ? src.length : end + 3;
      continue;
    }
    const close = src.indexOf('>', i);
    if (close === -1) break;
    const inner = src.slice(i + 1, close);
    i = close + 1;

    if (inner.startsWith('/')) {
      // Closing tag — pop until we find it (defensive for malformed input).
      const name = inner.slice(1).trim();
      for (let j = stack.length - 1; j > 0; j--) {
        if (stack[j]!.nodeName === name) {
          stack.length = j;
          break;
        }
      }
      continue;
    }

    // Opening or self-closing tag. Split name from attrs.
    const selfClosing = inner.endsWith('/');
    const body = selfClosing ? inner.slice(0, -1).trim() : inner.trim();
    const spaceIdx = body.search(/\s/);
    const tagName = spaceIdx === -1 ? body : body.slice(0, spaceIdx);
    const attrSrc = spaceIdx === -1 ? '' : body.slice(spaceIdx + 1);

    const node = makeNode(tagName);
    // Parse attributes: name="value" or name='value'.
    const attrRe = /([A-Za-z_:][A-Za-z0-9_.:-]*)\s*=\s*("([^"]*)"|'([^']*)')/g;
    let am: RegExpExecArray | null;
    while ((am = attrRe.exec(attrSrc)) !== null) {
      const aname = am[1] ?? '';
      const avalue = decodeEntities(am[3] ?? am[4] ?? '');
      node.attributes.push({ name: aname, value: avalue });
    }
    const parent = stack[stack.length - 1]!;
    parent.childNodes.push(node);
    if (!selfClosing) stack.push(node);
  }

  // Expose documentElement (first element child of the synthetic document).
  const docElement =
    root.childNodes.find((n) => n.nodeType === ELEMENT_NODE) ?? root;
  return {
    documentElement: docElement,
    getElementsByTagName(name: string) {
      return root.getElementsByTagName(name);
    },
  };
}

import { PkceAuthClient } from '@auth/pkce-client';
import { coalesceClusters } from '@content/triggers/coalesce';
import type { Finding } from '@shared/finding';
import { cognitoConfig, modelCloudFrontDomain, modelSignerApiUrl, policyApiUrl, s3Config } from '@shared/config';
import {
  isExtensionMessage,
  type AuthStatus,
  type ExtensionMessage,
  type QueueStatus,
  type ScanRequest,
  type ScanResult,
  type UploadStatus,
} from '@shared/messages';
import { loadSettings, onChange } from '@shared/settings-store';
import { DEFAULT_POLICY, policyTriggers, type ScanPolicy } from '@shared/scan-policy';
import { PolicyClient } from '@background/policy-client';
import { clearSignedCookies, prepareSignedCookies } from '@background/model-signer';
import { appendToBuffer, clearBuffer, clearAllBuffers } from '@background/accumulate-buffer';
import {
  MAX_QUEUE_SIZE,
  OfflineQueue,
  QueueFullError,
} from '@upload/offline-queue';
import { writeFindings } from '@upload/parquet-writer';
import { buildKey } from '@upload/partition-path';
import { S3Uploader } from '@upload/s3-uploader';

// ---------------------------------------------------------------------------
// Configuration — loaded from VITE_* env vars at build time (see .env.example).
// ---------------------------------------------------------------------------

const COGNITO_CONFIG = cognitoConfig();
const S3_CONFIG = s3Config();

/**
 * Policy API URL. `undefined` / empty disables org-policy fetching and the
 * SW falls back to DEFAULT_POLICY (manual only).
 */
const POLICY_API_URL = policyApiUrl();

/**
 * Model signer API URL + CloudFront domain. Both empty means the
 * finetuned-model flow is disabled; the extension will only load the
 * default openai/privacy-filter from the Hugging Face Hub.
 */
const MODEL_SIGNER_API_URL = modelSignerApiUrl();
const MODEL_CLOUDFRONT_DOMAIN = modelCloudFrontDomain();

/** 500 ms coalescing window from Requirement 14.10. */
const COALESCE_WINDOW_MS = 500;

/**
 * Per-tab cooldown (ms) for automatic triggers (enter_key, form_submit).
 * These fire on every keystroke or submit, so without rate-limiting a
 * fast typist could pile up dozens of scans. Manual triggers (icon_click,
 * context_menu, keyboard_shortcut) bypass this cooldown because the user
 * explicitly asked for the scan.
 *
 * The cooldown is cleared on navigation (see chrome.webNavigation handler)
 * so the next page load always gets a scan.
 */
const AUTO_TRIGGER_COOLDOWN_MS = 5_000;

/** Trigger kinds that participate in the per-tab cooldown. */
const AUTO_TRIGGERS = new Set<ScanRequest['trigger']>([
  'enter_key',
  'form_submit',
]);

// ---------------------------------------------------------------------------
// Singletons
// ---------------------------------------------------------------------------

const authClient = new PkceAuthClient(COGNITO_CONFIG);
const uploader = new S3Uploader({
  bucket: S3_CONFIG.bucket,
  kmsKeyArn: S3_CONFIG.kmsKeyArn,
  region: S3_CONFIG.region,
});
const offlineQueue = new OfflineQueue({ notify });

/** Policy client — disabled when POLICY_API_URL is empty. */
const policyClient = POLICY_API_URL
  ? new PolicyClient(POLICY_API_URL, async () => {
      const tokens = await authClient.refreshIfStale();
      return tokens?.idToken ?? null;
    })
  : null;

/** Latches a single WASM-fallback notification per SW lifetime. */
let wasmFallbackNotified = false;

/**
 * Per-tab timestamp of the last auto-trigger scan dispatched. Used by
 * `dispatchScan` to enforce {@link AUTO_TRIGGER_COOLDOWN_MS} — if a new
 * enter_key or form_submit arrives before the cooldown expires, we drop
 * it. Cleared when the tab navigates so the next page gets a fresh scan.
 */
const lastAutoScanAtByTab = new Map<number, number>();

/**
 * Per-tab timestamp of the last scan RESULT uploaded. Used to deduplicate
 * rapid-fire scan/result messages from the same tab (e.g., when the CS
 * sends multiple results within a short window due to trigger coalescing
 * edge cases). A result arriving within this window is still shown in the
 * popup but not re-uploaded to S3.
 */
const RESULT_DEDUP_WINDOW_MS = 3_000;
const lastUploadAtByTab = new Map<number | string, number>();

/**
 * Session-scoped upload telemetry. MV3 service workers are ephemeral, so
 * these counters reset whenever the SW restarts — that's a feature, not a
 * bug: the popup should reflect what happened in the user's current
 * session, not some stale lifetime number. The live queue depth comes
 * from the OfflineQueue directly, so the combination of counters + queue
 * depth lets the user distinguish "uploads are working" from "uploads are
 * stalled and piling up locally".
 */
const uploadStats = {
  uploaded: 0,
  failed: 0,
  lastUploadAt: undefined as string | undefined,
  lastFailureAt: undefined as string | undefined,
  lastFailureMessage: undefined as string | undefined,
};

// ---------------------------------------------------------------------------
// Offscreen document for model inference
// ---------------------------------------------------------------------------

let offscreenCreating: Promise<void> | null = null;

async function ensureOffscreen(): Promise<void> {
  const existing = await chrome.offscreen.hasDocument();
  if (existing) return;
  if (offscreenCreating) return offscreenCreating;
  offscreenCreating = chrome.offscreen.createDocument({
    url: 'src/offscreen/offscreen.html',
    reasons: [chrome.offscreen.Reason.WORKERS],
    justification: 'Run openai/privacy-filter ONNX model inference',
  });
  await offscreenCreating;
  offscreenCreating = null;
}

// ---------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------

/**
 * 1×1 transparent PNG as a data URL. Chrome's `notifications.create`
 * requires a non-empty `iconUrl` — an empty string surfaces
 * "Unable to successfully use the provided image." as a runtime error.
 * Until we ship a real icon asset, this is a valid image that loads
 * without a network round-trip and produces no visual artifact.
 */
const BLANK_ICON =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNgAAIAAAUAAen3ZhkAAAAASUVORK5CYII=';

/**
 * Thin wrapper around `chrome.notifications.create`. Best-effort — if the
 * API is unavailable or rejects, we log and move on rather than blowing up
 * the caller's pipeline. The callback consumes `chrome.runtime.lastError`
 * so a failed notification does not surface as an "Unchecked runtime.lastError"
 * in chrome://extensions.
 */
function notify(title: string, message: string): void {
  try {
    chrome.notifications?.create(
      {
        type: 'basic',
        iconUrl: BLANK_ICON,
        title,
        message,
      },
      () => {
        // Consume any pending lastError so Chrome doesn't bubble it up
        // to the extension errors panel.
        void chrome.runtime?.lastError;
      },
    );
  } catch (err) {
    console.error('service-worker: notify failed', err);
  }
}

// ---------------------------------------------------------------------------
// Scan coalescing
// ---------------------------------------------------------------------------
//
// We buffer incoming ScanRequests per tab, defer for COALESCE_WINDOW_MS,
// then apply `coalesceClusters` to the collected timestamps to pick one
// representative per cluster. This keeps the coalescing logic shared with
// the CS-side dispatcher (Property 19) and matches the requirement that
// bursts like "Enter + form_submit" only produce one scan.

interface PendingBucket {
  requests: ScanRequest[];
  timerId: ReturnType<typeof setTimeout> | null;
}

const pendingRequests = new Map<number, PendingBucket>();

function queueScanRequest(tabId: number, req: ScanRequest): void {
  let bucket = pendingRequests.get(tabId);
  if (!bucket) {
    bucket = { requests: [], timerId: null };
    pendingRequests.set(tabId, bucket);
  }
  bucket.requests.push(req);
  if (bucket.timerId !== null) clearTimeout(bucket.timerId);
  bucket.timerId = setTimeout(() => flushBucket(tabId), COALESCE_WINDOW_MS);
}

function flushBucket(tabId: number): void {
  const bucket = pendingRequests.get(tabId);
  if (!bucket) return;
  pendingRequests.delete(tabId);

  // Sort ascending so `coalesceClusters` sees a monotonic sequence — in
  // practice requests already arrive in order, but a defensive sort keeps
  // the invariant even if a late context-menu click races an Enter key.
  const sorted = [...bucket.requests].sort((a, b) => a.timestamp - b.timestamp);
  const clusters = coalesceClusters(
    sorted.map((r) => r.timestamp),
    COALESCE_WINDOW_MS,
  );

  // One dispatch per cluster, using the first request in each cluster as
  // representative. Matching is by index: the clusters preserve input order,
  // so `sorted[runningIdx]` is the cluster head.
  let cursor = 0;
  for (const cluster of clusters) {
    const rep = sorted[cursor];
    cursor += cluster.length;
    if (!rep) continue;
    void dispatchScan(tabId, rep);
  }
}

async function dispatchScan(tabId: number, req: ScanRequest): Promise<void> {
  // Policy gate, per trigger kind:
  //
  //   - `icon_click` is the "I really meant to scan THIS tab right now"
  //     button in the popup. It bypasses the policy table entirely and
  //     always dispatches. That's deliberate: the user has clicked a
  //     conspicuous button for this specific tab, and we don't want a
  //     missing/typo'd DynamoDB row to silently block them.
  //
  //   - Every other trigger is gated by the org policy. The policy can
  //     list multiple allowed trigger kinds per URL (e.g. `manual` AND
  //     `accumulate`), so one URL can accept both explicit clicks AND
  //     auto-scans. The mapping from `ScanRequest.trigger` to the
  //     policy trigger token is:
  //
  //         context_menu       → "manual"
  //         keyboard_shortcut  → "manual"
  //         enter_key          → "form_submit"
  //         form_submit        → "form_submit"
  //
  //     (`navigation` and `accumulate` arrive via different SW code
  //     paths — the webNavigation listener and the accumulate flush.
  //     They're gated at those seams.)
  //
  //   If the URL has no policy row OR the policy's trigger list does
  //   not include the kind required by this request, we reject the
  //   scan and notify the user.
  //
  //   When the policy client is not configured at all (no
  //   VITE_POLICY_API_URL), we open-fail so the extension still works
  //   in dev environments that never deployed the policy API.
  if (req.trigger !== 'icon_click' && policyClient !== null) {
    let tabUrl: string | undefined;
    try {
      const tab = await chrome.tabs.get(tabId);
      tabUrl = tab.url;
    } catch {
      // Tab gone or we can't read its URL — drop the scan silently.
      return;
    }
    if (!tabUrl || !tabUrl.startsWith('http')) {
      // chrome://, about:, view-source:, extension:// pages can't be
      // scanned anyway. Skip without ceremony.
      return;
    }
    try {
      const policy = await policyClient.getPolicy(tabUrl);
      const allowed = policyTriggers(policy);
      const required =
        req.trigger === 'context_menu' || req.trigger === 'keyboard_shortcut'
          ? 'manual'
          : req.trigger === 'enter_key' || req.trigger === 'form_submit'
          ? 'form_submit'
          : null;

      const rejected =
        !policy.enabled ||
        policy.urlPattern === '*' ||
        required === null ||
        !allowed.has(required);

      if (rejected) {
        console.log(
          `[SW] dispatchScan: rejecting ${req.trigger} on ${tabUrl} — ` +
            `policy.enabled=${policy.enabled} urlPattern=${policy.urlPattern} ` +
            `allowed=${[...allowed].join(',') || '(none)'} required=${required}`,
        );
        notify(
          'Scan policy blocked this trigger',
          `${req.trigger} is not allowed for this page by the org policy.`,
        );
        return;
      }
    } catch (err) {
      console.error('service-worker: policy lookup failed, rejecting scan', err);
      return;
    }
  }

  // Auto-trigger cooldown: drop enter_key / form_submit if the tab
  // produced one within the last AUTO_TRIGGER_COOLDOWN_MS. Manual triggers
  // (icon_click, context_menu, keyboard_shortcut) always dispatch — the
  // user explicitly asked for them.
  if (AUTO_TRIGGERS.has(req.trigger)) {
    const now = Date.now();
    const last = lastAutoScanAtByTab.get(tabId);
    if (last !== undefined && now - last < AUTO_TRIGGER_COOLDOWN_MS) {
      console.debug(
        `service-worker: dropping ${req.trigger} on tab ${tabId} (cooldown ${now - last}ms < ${AUTO_TRIGGER_COOLDOWN_MS}ms)`,
      );
      return;
    }
    lastAutoScanAtByTab.set(tabId, now);
  }

  // Stamp the tabId so the CS always knows which tab it belongs to, even
  // when the request originated from a trigger (context menu, command)
  // that only resolves the active tab at the SW layer.
  const msg: ScanRequest = { ...req, tabId };

  try {
    await chrome.tabs.sendMessage(tabId, msg);
    return;
  } catch (err) {
    // "Receiving end does not exist" means the content script isn't
    // loaded. Common causes:
    //   - Tab opened BEFORE the extension was installed/updated.
    //   - Page restricts content scripts (chrome://, chrome-extension://,
    //     Web Store, view-source:, file:// without explicit permission).
    // Try a one-shot on-demand injection via chrome.scripting and retry;
    // if that also fails, it's a restricted page — notify and give up.
    if (!isNoReceiverError(err)) {
      console.error('service-worker: dispatchScan failed', err);
      return;
    }
  }

  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['src/content/content-script.ts'],
    });
    await chrome.tabs.sendMessage(tabId, msg);
  } catch (err) {
    console.warn(
      'service-worker: on-demand injection failed (restricted page?)',
      err,
    );
    notify(
      'Cannot scan this page',
      'PII Detection can’t run on Chrome system pages, the Web Store, or view-source tabs. Open a regular web page and try again.',
    );
  }
}

/**
 * True when `tabs.sendMessage` rejected because no listener was
 * registered in the target tab (content script not loaded). We key off
 * the message text because Chrome doesn't expose a stable error code
 * for this case.
 */
function isNoReceiverError(err: unknown): boolean {
  const msg =
    err && typeof err === 'object' && 'message' in err
      ? String((err as { message?: unknown }).message ?? '')
      : String(err);
  return /Receiving end does not exist|Could not establish connection/i.test(msg);
}

// ---------------------------------------------------------------------------
// Result handling → upload pipeline
// ---------------------------------------------------------------------------

async function handleScanResult(result: ScanResult, tabId?: number): Promise<void> {
  console.log(
    `[SW] handleScanResult: ${result.findings.length} findings from ${result.pageUrl}`,
  );

  // Patch user_id from the Cognito User Pool sub (from the ID token).
  // This is the human-stable identity — the same UUID the user sees in
  // the Cognito console and that admins can look up by username.
  let patchedFindings = result.findings;
  let creds: Awaited<ReturnType<typeof authClient.getAwsCreds>> = null;
  try {
    creds = await authClient.getAwsCreds();
    if (creds) {
      const tokens = await authClient.refreshIfStale();
      const sub = tokens ? (decodeSub(tokens.idToken) ?? '') : '';
      if (sub) {
        patchedFindings = result.findings.map((f) => ({
          ...f,
          user_id: sub,
        }));
        console.log(`[SW] patched findings with user_id=${sub}`);
      } else {
        console.warn('[SW] id token has no sub; user_id will be blank');
      }
    } else {
      console.warn('[SW] no creds available; user_id will be blank');
    }
  } catch (err) {
    console.error('[SW] failed to fetch creds / patch user_id', err);
  }

  // Echo to the popup so its counts grid updates regardless of whether the
  // upload pipeline succeeds. The popup filters messages by `type` itself.
  try {
    await chrome.runtime.sendMessage(result);
  } catch {
    // Popup might not be open — that's fine.
  }

  if (patchedFindings.length === 0) return;

  // Deduplicate rapid-fire results from the same tab. The CS can emit
  // multiple scan/result messages within a short window (e.g., trigger
  // coalescing edge cases). Show all of them in the popup but only
  // upload the first one per RESULT_DEDUP_WINDOW_MS per page URL.
  const now = Date.now();
  const dedupKey: number | string = tabId ?? result.pageUrl;
  const lastUpload = lastUploadAtByTab.get(dedupKey);
  if (lastUpload !== undefined && now - lastUpload < RESULT_DEDUP_WINDOW_MS) {
    console.log(`[SW] dedup: skipping upload for ${result.pageUrl} (${now - lastUpload}ms since last)`);
    return;
  }
  lastUploadAtByTab.set(dedupKey, now);

  // Honor the user's autoUpload toggle. When disabled we still broadcast
  // the result to the popup (counts grid) but do NOT serialize or enqueue
  // anything — findings stay entirely local.
  const settings = await loadSettings();
  console.log('[SW] autoUpload setting:', settings.upload.autoUpload);
  if (!settings.upload.autoUpload) {
    console.debug(
      'service-worker: autoUpload disabled, keeping findings local',
    );
    return;
  }

  try {
    console.log('[SW] writing Parquet...');
    const body = await writeFindings(patchedFindings);
    console.log(`[SW] Parquet written: ${body.byteLength} bytes`);
    const firstFinding = patchedFindings[0] as Finding;

    // Refuse to upload with an empty user_id — the IAM policy scopes
    // PutObject to `findings/user_id=<identityId>/*`, so an empty prefix
    // is guaranteed to return 403. Enqueue for later retry when creds
    // become available.
    if (!firstFinding.user_id) {
      console.warn('[SW] skipping upload: user_id is empty (not signed in yet?); enqueuing');
      const key = buildKey(firstFinding);
      await enqueueForLater(key, body);
      return;
    }

    const key = buildKey(firstFinding);
    console.log('[SW] S3 key:', key);

    if (!creds) {
      // Already warned above; re-check in case getAwsCreds transiently
      // failed and we can retry next scan.
      console.log('[SW] enqueuing for later (no creds)');
      await enqueueForLater(key, body);
      return;
    }

    try {
      console.log('[SW] uploading to S3...');
      await uploader.put(key, body, creds);
      console.log('[SW] upload succeeded');
      uploadStats.uploaded += 1;
      uploadStats.lastUploadAt = new Date().toISOString();
    } catch (uploadErr) {
      console.error('service-worker: upload failed, enqueuing', uploadErr);
      uploadStats.failed += 1;
      uploadStats.lastFailureAt = new Date().toISOString();
      uploadStats.lastFailureMessage =
        uploadErr instanceof Error
          ? uploadErr.message.slice(0, 200)
          : String(uploadErr).slice(0, 200);
      notify(
        'Upload failed',
        'Findings saved locally and will retry later.',
      );
      await enqueueForLater(key, body);
    }

    await broadcastQueueStatus();
  } catch (err) {
    console.error('service-worker: scan result handling failed', err);
  }
}

async function enqueueForLater(key: string, body: Uint8Array): Promise<void> {
  try {
    await offlineQueue.enqueue({ key, body, retries: 0 });
  } catch (err) {
    if (err instanceof QueueFullError) {
      // `OfflineQueue` already emitted the one-shot queue-full notification
      // via the injected `notify`; nothing else to do here.
      return;
    }
    throw err;
  } finally {
    await broadcastQueueStatus();
  }
}

async function broadcastQueueStatus(): Promise<void> {
  try {
    const size = await offlineQueue.size();
    const msg: QueueStatus = {
      type: 'queue/status',
      size,
      paused: size >= MAX_QUEUE_SIZE,
    };
    await chrome.runtime.sendMessage(msg);
  } catch {
    // No listener open — expected when popup is closed.
  }
  // Piggyback an upload/status broadcast so the popup's upload panel stays
  // in sync with the queue depth without needing a second round-trip.
  await broadcastUploadStatus();
}

async function broadcastUploadStatus(): Promise<void> {
  try {
    const size = await offlineQueue.size();
    const msg: UploadStatus = {
      type: 'upload/status',
      uploaded: uploadStats.uploaded,
      failed: uploadStats.failed,
      queued: size,
      ...(uploadStats.lastUploadAt !== undefined
        ? { lastUploadAt: uploadStats.lastUploadAt }
        : {}),
      ...(uploadStats.lastFailureAt !== undefined
        ? { lastFailureAt: uploadStats.lastFailureAt }
        : {}),
      ...(uploadStats.lastFailureMessage !== undefined
        ? { lastFailureMessage: uploadStats.lastFailureMessage }
        : {}),
    };
    await chrome.runtime.sendMessage(msg);
  } catch {
    // No listener open — expected when popup is closed.
  }
}

// ---------------------------------------------------------------------------
// Queue drain (startup + post-success retries)
// ---------------------------------------------------------------------------

/**
 * Repeatedly invoke `offlineQueue.drain` while forward progress is made.
 * Each pass uploads every currently-queued entry in insertion order; a
 * single failure inside the pass stops the loop so the SW doesn't spin on
 * a persistent error (the inner `S3Uploader` already retried with
 * exponential backoff).
 */
async function drainQueue(): Promise<void> {
  try {
    // Purge unusable items: batches enqueued before sign-in have
    // `user_id=` empty baked into their S3 key, which the IAM policy
    // will reject. Drop them so the drain loop makes forward progress
    // instead of retrying unsendable items forever.
    const initialSize = await offlineQueue.size();
    console.log(`[SW] drainQueue: starting, queue size=${initialSize}`);
    let purged = 0;
    for (;;) {
      const head = await offlineQueue.peek();
      if (!head) {
        console.log(`[SW] drainQueue: peek returned null (queue empty)`);
        break;
      }
      console.log(`[SW] drainQueue: head key=${head.item.key}`);
      if (head.item.key.includes('/user_id=/')) {
        await offlineQueue.remove(head.queueKey);
        purged++;
      } else {
        console.log(`[SW] drainQueue: head has valid user_id, stopping purge`);
        break;
      }
    }
    if (purged > 0) {
      console.warn(`[SW] drainQueue: purged ${purged} unusable (empty user_id) items`);
    }

    const creds = await authClient.getAwsCreds();
    if (!creds) {
      console.log('[SW] drainQueue: no creds, skipping upload pass');
      return;
    }

    console.log(`[SW] drainQueue: starting upload pass, queue size=${await offlineQueue.size()}`);
    for (;;) {
      const { drained } = await offlineQueue.drain(async (item) => {
        console.log(`[SW] drainQueue: uploading key=${item.key}`);
        await uploader.put(item.key, item.body, creds);
        uploadStats.uploaded += 1;
        uploadStats.lastUploadAt = new Date().toISOString();
      });
      console.log(`[SW] drainQueue: drain pass complete, drained=${drained}`);
      if (drained === 0) break;
    }
  } catch (err) {
    console.error('service-worker: drainQueue failed', err);
  } finally {
    await broadcastQueueStatus();
  }
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

/**
 * Lightweight JWT payload decoder. Extracts `cognito:username` (the
 * human-readable username like "michshap") from the ID token. Falls back
 * to `sub` (UUID) if the username claim is absent.
 * Signature verification is not needed — the token came from our own
 * `refreshIfStale` over TLS.
 */
function decodeSub(idToken: string): string | undefined {
  try {
    const parts = idToken.split('.');
    if (parts.length < 2 || !parts[1]) return undefined;
    const padded =
      parts[1].replace(/-/g, '+').replace(/_/g, '/') +
      '==='.slice((parts[1].length + 3) % 4);
    const payload = JSON.parse(atob(padded)) as {
      sub?: unknown;
      'cognito:username'?: unknown;
    };
    // Prefer the human-readable username over the UUID sub.
    const username = payload['cognito:username'];
    if (typeof username === 'string' && username.length > 0) return username;
    return typeof payload.sub === 'string' ? payload.sub : undefined;
  } catch {
    return undefined;
  }
}

async function broadcastAuth(status: AuthStatus): Promise<void> {
  try {
    await chrome.runtime.sendMessage(status);
  } catch {
    // No listener open.
  }
}

async function handleSignIn(): Promise<void> {
  console.log('[SW] handleSignIn: starting PKCE flow');
  try {
    const result = await authClient.signIn();
    console.log('[SW] handleSignIn: PKCE succeeded, userId=', result.userId);
    console.log('[SW] handleSignIn: tokens expiresAt=', new Date(result.tokens.expiresAt).toISOString());
    await broadcastAuth({ type: 'auth/status', signedIn: true, userId: result.userId });
    console.log('[SW] handleSignIn: auth/status broadcast sent');
    // A fresh sign-in is the natural moment to flush anything that was
    // queued while the user was signed out.
    void drainQueue();
  } catch (err) {
    console.error('[SW] handleSignIn: signIn failed', err);
    await broadcastAuth({ type: 'auth/status', signedIn: false });
  }
}

async function handleSignOut(): Promise<void> {
  try {
    await authClient.signOut();
    // Best-effort: also clear the model signed cookies so a subsequent
    // user (if they share the profile) can't inherit our access.
    if (MODEL_CLOUDFRONT_DOMAIN) {
      await clearSignedCookies(MODEL_CLOUDFRONT_DOMAIN).catch((err) => {
        console.warn('service-worker: clearSignedCookies failed', err);
      });
    }
  } catch (err) {
    console.error('service-worker: signOut failed', err);
  } finally {
    await broadcastAuth({ type: 'auth/status', signedIn: false });
  }
}

/**
 * Open the configured test page in a new tab.
 *
 * Flow:
 *   1. Read `settings.demo.linkMintUrl` — the URL of a `/demo-link`-style
 *      endpoint the user has pointed us at.
 *   2. Refresh the ID token if stale; abort if the user isn't signed in.
 *   3. GET the endpoint with `Authorization: <id-token>` and expect a
 *      JSON response shaped `{ url: string }`.
 *   4. `chrome.tabs.create` on the returned URL.
 *
 * The indirection exists because API Gateway Cognito authorizers only
 * accept the `Authorization` header, which browsers can't attach to a
 * plain tab navigation. The `/demo-link` endpoint mints a short-lived
 * signed URL that *does* work as a plain navigation — see the CDK
 * `PiiPolicy` stack for the server side.
 */
async function handleDemoOpen(): Promise<{ type: 'demo/open-result'; ok: boolean; error?: string }> {
  try {
    const settings = await loadSettings();
    const mintUrl = settings.demo?.linkMintUrl?.trim() ?? '';
    if (!mintUrl) {
      return {
        type: 'demo/open-result',
        ok: false,
        error: 'Test page URL is not configured. Set it in Options.',
      };
    }
    const tokens = await authClient.refreshIfStale();
    if (!tokens?.idToken) {
      return {
        type: 'demo/open-result',
        ok: false,
        error: 'Not signed in. Sign in first, then try again.',
      };
    }

    const res = await fetch(mintUrl, {
      method: 'GET',
      headers: { Authorization: tokens.idToken },
    });
    if (!res.ok) {
      return {
        type: 'demo/open-result',
        ok: false,
        error: `Mint request failed (${res.status}). Check the URL in Options.`,
      };
    }

    // Expect JSON with `{ url }`. Accept plain text if it looks like a URL
    // so this works against servers that return the URL directly too.
    const contentType = res.headers.get('Content-Type') ?? '';
    let targetUrl: string | undefined;
    if (contentType.includes('application/json')) {
      const data = (await res.json()) as { url?: unknown };
      if (typeof data.url === 'string' && data.url.length > 0) {
        targetUrl = data.url;
      }
    } else {
      const text = (await res.text()).trim();
      if (text.startsWith('http://') || text.startsWith('https://')) {
        targetUrl = text;
      }
    }

    if (!targetUrl) {
      return {
        type: 'demo/open-result',
        ok: false,
        error: 'Mint endpoint did not return a URL.',
      };
    }

    await chrome.tabs.create({ url: targetUrl });
    return { type: 'demo/open-result', ok: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('service-worker: handleDemoOpen failed', err);
    return {
      type: 'demo/open-result',
      ok: false,
      error: `Open test page failed: ${message}`,
    };
  }
}

/**
 * Mint CloudFront signed cookies for the fine-tuned model distribution
 * and plant them on the CloudFront domain. Called by the offscreen
 * document before loading a fine-tuned model so Transformers.js's
 * credentialed fetches can authenticate without any per-file signing.
 *
 * No-op (returns an error) when {@link MODEL_SIGNER_API_URL} /
 * {@link MODEL_CLOUDFRONT_DOMAIN} aren't configured at build time.
 */
async function handleModelPrepare(
  ttlSeconds?: number,
): Promise<{ type: 'model/prepare-result'; ok: boolean; domain?: string; expires?: number; error?: string }> {
  try {
    if (!MODEL_SIGNER_API_URL || !MODEL_CLOUDFRONT_DOMAIN) {
      return {
        type: 'model/prepare-result',
        ok: false,
        error:
          'Model signer not configured. Set VITE_MODEL_SIGNER_API_URL ' +
          'and VITE_MODEL_CLOUDFRONT_DOMAIN in the extension build environment.',
      };
    }
    const tokens = await authClient.refreshIfStale();
    if (!tokens?.idToken) {
      return {
        type: 'model/prepare-result',
        ok: false,
        error: 'Not signed in. Sign in before loading the fine-tuned model.',
      };
    }
    const result = await prepareSignedCookies(
      MODEL_SIGNER_API_URL,
      tokens.idToken,
      ttlSeconds ?? 3600,
    );
    return {
      type: 'model/prepare-result',
      ok: true,
      domain: result.domain,
      expires: result.expires,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('service-worker: handleModelPrepare failed', err);
    return { type: 'model/prepare-result', ok: false, error: message };
  }
}

/**
 * Diagnose the CloudFront model download path end-to-end. Returns a
 * per-step report the options page renders as a checklist.
 *
 * The test walks the exact chain the offscreen document would take at
 * scan time, minus the final Transformers.js load (which downloads
 * gigabytes). We probe just one small object — `config.json` — to
 * confirm edge auth works; the rest is inference.
 */
async function handleModelTestConnectivity(): Promise<{
  type: 'model/test-connectivity-result';
  ok: boolean;
  steps: Array<{ name: string; ok: boolean; message: string; durationMs?: number }>;
  domain?: string;
}> {
  const steps: Array<{ name: string; ok: boolean; message: string; durationMs?: number }> = [];
  const record = (name: string, ok: boolean, message: string, startedAt?: number): void => {
    const durationMs =
      startedAt !== undefined ? Math.max(0, Math.round(performance.now() - startedAt)) : undefined;
    steps.push(durationMs !== undefined ? { name, ok, message, durationMs } : { name, ok, message });
  };

  // Step 1: config present?
  if (!MODEL_SIGNER_API_URL) {
    record('Build config', false, 'VITE_MODEL_SIGNER_API_URL is empty — rebuild with the signer API URL from the ModelHostingStack.');
    return { type: 'model/test-connectivity-result', ok: false, steps };
  }
  if (!MODEL_CLOUDFRONT_DOMAIN) {
    record('Build config', false, 'VITE_MODEL_CLOUDFRONT_DOMAIN is empty — rebuild with the CloudFront domain from the ModelHostingStack.');
    return { type: 'model/test-connectivity-result', ok: false, steps };
  }
  record('Build config', true, `Signer API and CloudFront domain configured`);

  // Step 2: cognito token available?
  let idToken: string | null = null;
  {
    const t0 = performance.now();
    try {
      const tokens = await authClient.refreshIfStale();
      idToken = tokens?.idToken ?? null;
    } catch (err) {
      record('Cognito ID token', false, `Token refresh failed: ${err instanceof Error ? err.message : String(err)}`, t0);
      return { type: 'model/test-connectivity-result', ok: false, steps, domain: MODEL_CLOUDFRONT_DOMAIN };
    }
    if (!idToken) {
      record('Cognito ID token', false, 'Not signed in. Click Sign in first, then retry.', t0);
      return { type: 'model/test-connectivity-result', ok: false, steps, domain: MODEL_CLOUDFRONT_DOMAIN };
    }
    record('Cognito ID token', true, 'Fresh ID token available', t0);
  }

  // Step 3: signer API returns cookies?
  let signed: { domain: string; expires: number } | null = null;
  {
    const t0 = performance.now();
    try {
      signed = await prepareSignedCookies(MODEL_SIGNER_API_URL, idToken, 3600);
    } catch (err) {
      record(
        'Signer API',
        false,
        `GET /sign-cookies failed: ${err instanceof Error ? err.message : String(err)}`,
        t0,
      );
      return { type: 'model/test-connectivity-result', ok: false, steps, domain: MODEL_CLOUDFRONT_DOMAIN };
    }
    const secondsLeft = Math.max(0, signed.expires - Math.floor(Date.now() / 1000));
    record(
      'Signer API',
      true,
      `Cookies minted and planted on ${signed.domain} (TTL ${secondsLeft}s)`,
      t0,
    );
  }

  // Step 4: CloudFront returns a config.json under the wildcard path?
  {
    const t0 = performance.now();
    const probeUrl = `https://${signed.domain}/browser-model/privacy-filter-ft-v2/config.json`;
    try {
      const res = await fetch(probeUrl, {
        method: 'GET',
        credentials: 'include',
        cache: 'no-store',
      });
      if (!res.ok) {
        record(
          'CloudFront edge',
          false,
          `HTTP ${res.status} ${res.statusText}. ` +
            (res.status === 403
              ? 'Signed cookies rejected — double-check the distribution trusts the current key group.'
              : res.status === 404
              ? 'config.json not found — run the notebook cell 39 to upload the model.'
              : 'Unexpected status.'),
          t0,
        );
        return { type: 'model/test-connectivity-result', ok: false, steps, domain: signed.domain };
      }
      // Step 5: body is a real config.json?
      const body = await res.text();
      let parsed: unknown;
      try {
        parsed = JSON.parse(body);
      } catch {
        record('Model payload', false, `Response was not valid JSON (got ${body.length} bytes).`, t0);
        return { type: 'model/test-connectivity-result', ok: false, steps, domain: signed.domain };
      }
      const cfg = parsed as { id2label?: Record<string, unknown>; model_type?: string };
      if (!cfg || typeof cfg.model_type !== 'string' || !cfg.id2label) {
        record(
          'Model payload',
          false,
          'config.json is reachable but does not look like a Transformers.js model config (missing model_type / id2label).',
          t0,
        );
        return { type: 'model/test-connectivity-result', ok: false, steps, domain: signed.domain };
      }
      const labelCount = Object.keys(cfg.id2label).length;
      record(
        'Model payload',
        true,
        `config.json OK: model_type=${cfg.model_type}, ${labelCount} labels`,
        t0,
      );
    } catch (err) {
      record(
        'CloudFront edge',
        false,
        `fetch() threw: ${err instanceof Error ? err.message : String(err)}. ` +
          'Check the CSP allows *.cloudfront.net and the manifest has host_permissions for it.',
        t0,
      );
      return { type: 'model/test-connectivity-result', ok: false, steps, domain: signed.domain };
    }
  }

  return {
    type: 'model/test-connectivity-result',
    ok: true,
    steps,
    domain: signed.domain,
  };
}

async function refreshAuthOnLoad(): Promise<void> {
  try {
    const tokens = await authClient.refreshIfStale();
    if (!tokens) {
      await broadcastAuth({ type: 'auth/status', signedIn: false });
      return;
    }
    const userId = decodeSub(tokens.idToken);
    await broadcastAuth(
      userId
        ? { type: 'auth/status', signedIn: true, userId }
        : { type: 'auth/status', signedIn: true },
    );
  } catch (err) {
    console.error('service-worker: refreshAuthOnLoad failed', err);
  }
}

// ---------------------------------------------------------------------------
// Trigger entry points: context menu + keyboard command
// ---------------------------------------------------------------------------

async function triggerScanOnActiveTab(trigger: ScanRequest['trigger']): Promise<void> {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) return;
    queueScanRequest(tab.id, {
      type: 'scan/request',
      trigger,
      timestamp: Date.now(),
      tabId: tab.id,
    });
  } catch (err) {
    console.error('service-worker: triggerScanOnActiveTab failed', err);
  }
}

/**
 * Called when a tab finishes loading. If the org policy for the URL
 * specifies "navigation" trigger, dispatch a scan automatically.
 * Respects the user's global "background scanning" setting.
 */
async function handleNavigationTrigger(tabId: number, url: string): Promise<void> {
  if (!policyClient) return;
  // Skip chrome:// and extension pages.
  if (!url.startsWith('http://') && !url.startsWith('https://')) return;
  try {
    const settings = await loadSettings();
    if (!settings.upload.autoUpload) return; // user disabled background scanning
    if (!settings.upload.backgroundScan) return; // user disabled org-policy scanning
    const policy = await policyClient.getPolicy(url);
    if (!policy.enabled || policy.trigger !== 'navigation') return;
    console.log(`[SW] navigation trigger for ${url} (policy: ${policy.urlPattern})`);
    queueScanRequest(tabId, {
      type: 'scan/request',
      trigger: 'icon_click', // reuse icon_click semantics — full page scan
      timestamp: Date.now(),
      tabId,
    });
  } catch (err) {
    console.error('service-worker: handleNavigationTrigger failed', err);
  }
}

/**
 * Called by the content script when the user sends a chat message
 * (Enter key in an accumulate-policy tab). Appends to the per-tab
 * buffer and flushes when the window expires or the buffer is full.
 */
async function handleAccumulateText(tabId: number, url: string, text: string): Promise<void> {
  if (!policyClient) {
    console.log('[SW] accumulate: policyClient not configured (POLICY_API_URL empty)');
    return;
  }
  try {
    const settings = await loadSettings();
    if (!settings.upload.autoUpload) return;
    if (!settings.upload.backgroundScan) {
      console.log('[SW] accumulate: backgroundScan disabled in settings');
      // Also clear any stale buffer so a previously-scheduled flush
      // doesn't fire after the user disabled the toggle.
      clearBuffer(tabId);
      return;
    }
    const policy = await policyClient.getPolicy(url);
    console.log(`[SW] accumulate: policy for ${url} = trigger:${policy.trigger} enabled:${policy.enabled}`);
    if (!policy.enabled || policy.trigger !== 'accumulate') {
      // URL isn't under an accumulate policy — drop any stale buffer.
      clearBuffer(tabId);
      return;
    }
    const windowMs = (policy.accumulateWindowMinutes ?? 5) * 60 * 1000;
    const maxChars = policy.accumulateMaxChars ?? 10_000;
    console.log(`[SW] accumulate: buffering ${text.length} chars for tab ${tabId} (window=${windowMs}ms)`);
    appendToBuffer(tabId, text, { windowMs, maxChars }, (_flushedText) => {
      // Re-check settings + policy at FLUSH time. The user may have
      // disabled backgroundScan after the buffer was populated, or the
      // policy may have changed. Don't fire a scan that would surprise them.
      void (async () => {
        try {
          const flushSettings = await loadSettings();
          if (!flushSettings.upload.autoUpload || !flushSettings.upload.backgroundScan) {
            console.log('[SW] accumulate flush skipped: user disabled background scanning');
            return;
          }
          const flushPolicy = await policyClient.getPolicy(url);
          if (!flushPolicy.enabled || flushPolicy.trigger !== 'accumulate') {
            console.log('[SW] accumulate flush skipped: policy changed');
            return;
          }
          console.log(`[SW] accumulate flush for tab ${tabId}, triggering scan`);
          queueScanRequest(tabId, {
            type: 'scan/request',
            trigger: 'icon_click',
            timestamp: Date.now(),
            tabId,
          });
        } catch (err) {
          console.error('[SW] accumulate flush check failed', err);
        }
      })();
    });
  } catch (err) {
    console.error('service-worker: handleAccumulateText failed', err);
  }
}

// ---------------------------------------------------------------------------
// Event wiring
// ---------------------------------------------------------------------------

// Context menu + startup tasks fire on install/update and at browser start.
//
// `chrome.contextMenus.create({ id: 'scan-pii' })` throws
// "Cannot create item with duplicate id scan-pii" if the item is
// already registered — which happens when `onInstalled` re-fires (e.g.
// on extension update) or when the SW got terminated and re-registered
// the listener mid-session. Guard with `removeAll` first so the state
// is always fresh. Consume `chrome.runtime.lastError` inside the
// callbacks so a spurious error never bubbles up to
// `chrome://extensions`'s error panel.
function ensureContextMenu(): void {
  const menus = chrome.contextMenus;
  if (menus === undefined) return; // permission missing or older Chrome.
  menus.removeAll(() => {
    // Swallow lastError from removeAll (empty menu is not an error).
    void chrome.runtime?.lastError;
    menus.create(
      {
        id: 'scan-pii',
        title: 'Scan for PII',
        contexts: ['page'],
      },
      () => {
        // Swallow lastError on create — duplicate-id / flaky state
        // must not surface in the error panel.
        const err = chrome.runtime?.lastError;
        if (err) {
          console.debug(
            'service-worker: contextMenus.create lastError swallowed:',
            err.message,
          );
        }
      },
    );
  });
}

chrome.runtime.onInstalled.addListener(() => {
  ensureContextMenu();
  void drainQueue();
  void refreshAuthOnLoad();
});

chrome.runtime.onStartup.addListener(() => {
  ensureContextMenu();
  void drainQueue();
  void refreshAuthOnLoad();
});

chrome.contextMenus?.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== 'scan-pii' || !tab?.id) return;
  queueScanRequest(tab.id, {
    type: 'scan/request',
    trigger: 'context_menu',
    timestamp: Date.now(),
    tabId: tab.id,
  });
});

chrome.commands?.onCommand.addListener((command) => {
  if (command === 'scan_pii') {
    void triggerScanOnActiveTab('keyboard_shortcut');
  }
});

// Clear the auto-trigger cooldown on tab navigation so the next page
// always gets a fresh scan budget. Fires on URL changes, reloads, and
// forward/back navigation. We also clean up when the tab closes.
chrome.tabs?.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === 'loading') {
    lastAutoScanAtByTab.delete(tabId);
    // Clear any accumulate buffer for this tab — new page, fresh start.
    clearBuffer(tabId);
  }
  if (changeInfo.status === 'complete' && tab.url) {
    // Navigation trigger: if the org policy for this URL says "navigation",
    // auto-scan the page once it finishes loading.
    void handleNavigationTrigger(tabId, tab.url);
  }
});
chrome.tabs?.onRemoved.addListener((tabId) => {
  lastAutoScanAtByTab.delete(tabId);
  lastUploadAtByTab.delete(tabId);
  pendingRequests.delete(tabId);
  clearBuffer(tabId);
});

// Settings changes: when backgroundScan is turned off, immediately purge
// any pending accumulate buffers so a scheduled flush can't fire after the
// user disabled the toggle. Also drop the policy-client cache so the next
// decision uses fresh data.
let _lastBackgroundScan: boolean | undefined;
onChange((next) => {
  console.debug('service-worker: settings changed', next.operatingPoint);
  const nowBg = next.upload.backgroundScan === true;
  if (_lastBackgroundScan === true && nowBg === false) {
    console.log('[SW] backgroundScan turned OFF — clearing all accumulate buffers');
    clearAllBuffers();
    policyClient?.invalidate();
  }
  _lastBackgroundScan = nowBg;
});
// Initialize the tracking value so the first real change is detected.
void loadSettings().then((s) => { _lastBackgroundScan = s.upload.backgroundScan; });

// Main message router. Narrow through the shared guard first so we only
// ever dispatch on known message types.
chrome.runtime.onMessage.addListener((raw, sender, sendResponse) => {
  // auth/get-token: options page requests the current ID token so it can
  // call the policy API directly (read-only, no state change).
  if (raw?.type === 'auth/get-token') {
    (async () => {
      try {
        const tokens = await authClient.refreshIfStale();
        sendResponse({ idToken: tokens?.idToken ?? null });
      } catch {
        sendResponse({ idToken: null });
      }
    })();
    return true; // keep channel open for async sendResponse
  }

  // Handle offscreen/classify before the ExtensionMessage guard since
  // it's an internal message type not in the union.
  if (raw?.type === 'offscreen/classify' && !raw?._fromSW) {
    // Forward to the offscreen doc with a flag so we don't re-handle it.
    (async () => {
      try {
        await ensureOffscreen();
        const response = await chrome.runtime.sendMessage({ ...raw, _fromSW: true });
        sendResponse(response);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        sendResponse({ ok: false, error: message });
      }
    })();
    return true; // keep channel open for async sendResponse
  }

  if (!isExtensionMessage(raw)) return false;
  const msg = raw as ExtensionMessage;
  console.log('[SW] router: received message type=', msg.type);

  switch (msg.type) {
    case 'scan/request': {
      console.log('[SW] scan/request trigger=', msg.trigger, 'tabId=', sender.tab?.id ?? msg.tabId);
      // Resolve tabId: prefer the sender's tab (CS-originated) over any
      // explicit field, falling back to the active tab for popup clicks.
      const tabId = sender.tab?.id ?? msg.tabId;
      if (typeof tabId === 'number') {
        queueScanRequest(tabId, { ...msg, tabId });
      } else {
        void triggerScanOnActiveTab(msg.trigger);
      }
      return false;
    }
    case 'scan/result': {
      console.log('[SW] scan/result received, findings=', msg.findings.length);
      void handleScanResult(msg, sender.tab?.id);
      return false;
    }
    case 'redaction/undo': {
      // Forward to the target tab; CS handles the actual DOM restoration.
      void chrome.tabs.sendMessage(msg.tabId, msg).catch((err) => {
        console.error('service-worker: undo forward failed', err);
      });
      return false;
    }
    case 'auth/signin': {
      void handleSignIn();
      return false;
    }
    case 'auth/signout': {
      void handleSignOut();
      return false;
    }
    case 'demo/open': {
      // Async — keep the channel open so sendResponse can deliver a result.
      void handleDemoOpen().then((result) => {
        try {
          sendResponse(result);
        } catch {
          /* caller may have disconnected */
        }
        // Broadcast too so options/popup listening via onMessage can react.
        void chrome.runtime.sendMessage(result).catch(() => {
          /* no listener open */
        });
      });
      return true;
    }
    case 'model/prepare': {
      // Offscreen → SW: mint CloudFront signed cookies for the model
      // distribution and plant them on the CF domain before Transformers.js
      // starts fetching.
      void handleModelPrepare(msg.ttlSeconds).then((result) => {
        try {
          sendResponse(result);
        } catch {
          /* caller may have disconnected */
        }
      });
      return true;
    }
    case 'model/test-connectivity': {
      // Options page → SW: walk the full CloudFront model path and
      // send back a per-step report.
      void handleModelTestConnectivity().then((result) => {
        try {
          sendResponse(result);
        } catch {
          /* caller may have disconnected */
        }
      });
      return true;
    }
    case 'settings/get': {
      // Offscreen → SW: offscreen documents cannot reliably read
      // chrome.storage.local (Chrome behavior varies by version /
      // partitioning), so the SW is the source of truth for settings.
      void loadSettings().then((s) => {
        try {
          sendResponse({ type: 'settings/get-result', ok: true, settings: s });
        } catch {
          /* caller disconnected */
        }
      }).catch((err) => {
        try {
          sendResponse({
            type: 'settings/get-result',
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        } catch {
          /* caller disconnected */
        }
      });
      return true;
    }
    case 'model/backend-fallback': {
      if (!wasmFallbackNotified) {
        wasmFallbackNotified = true;
        notify(
          'Using WASM backend',
          'WebGPU unavailable; scans may run slower.',
        );
      }
      return false;
    }
    case 'status/refresh': {
      // Popup just opened — re-broadcast current auth, queue, and upload
      // state so the UI can render real values instead of optimistic defaults.
      void refreshAuthOnLoad();
      void broadcastQueueStatus();
      void broadcastUploadStatus();
      return false;
    }
    case 'accumulate/text': {
      // Chat message sent — append to the per-tab accumulate buffer.
      const tabId = sender.tab?.id;
      if (typeof tabId === 'number') {
        void handleAccumulateText(tabId, msg.pageUrl, msg.text);
      }
      return false;
    }
    default:
      return false;
  }
});

// Unhandled-rejection safety net: MV3 restarts SWs on uncaught errors, and
// a noisy rejection here would prematurely teardown an in-flight upload.
self.addEventListener('unhandledrejection', (ev) => {
  console.error('service-worker: unhandled rejection', ev.reason);
});

// Kick off auth refresh + drain at module load so a freshly-restarted SW
// (not just one triggered by onInstalled/onStartup) re-syncs state.
console.log('====================================================');
console.log('[SW] service worker module loaded at', new Date().toISOString());
console.log('[SW] if you see this, you are looking at the RIGHT console');
console.log('[SW] open chrome://extensions → PII Detection → "service worker" link');
console.log('====================================================');
// Write the policy API URL to storage so the options page can read it.
if (POLICY_API_URL) {
  void chrome.storage.local.set({ 'policy-api-url': POLICY_API_URL });
}
// Publish the S3 bucket name too so the popup's "View findings in S3" deep
// link doesn't need its own env lookup at runtime.
void chrome.storage.local.set({
  's3-bucket': S3_CONFIG.bucket,
  'aws-region': S3_CONFIG.region,
});
void refreshAuthOnLoad();
void drainQueue();
void ensureOffscreen();
