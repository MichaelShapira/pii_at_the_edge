/**
 * Popup entry point.
 *
 * The popup is a small, stateless viewer over broadcasts from the service
 * worker (SW). It:
 *
 *   - Subscribes to `chrome.runtime.onMessage` and updates the UI on
 *     `scan/result`, `auth/status`, and `queue/status` messages.
 *   - Sends `scan/request` when the user clicks the "Scan this tab" button
 *     (popup-initiated icon_click semantics).
 *   - Sends `redaction/undo` to the active tab (routed through the SW) to
 *     restore any applied redactions.
 *
 * No persistent state is kept here — the popup is recreated every time it
 * is opened. Counts are rebuilt from the most recent `scan/result`.
 *
 * @see Requirements 1.4, 13.6
 */

import { PII_CATEGORIES, type PiiCategory } from '../shared/finding';
import {
  isExtensionMessage,
  type ScanRequest,
  type UndoRequest,
} from '../shared/messages';
import { loadSettings, onChange } from '../shared/settings-store';
import type { Settings } from '../shared/settings';

// ---------------------------------------------------------------------------
// Small DOM helpers. Throw on missing elements so a broken popup.html fails
// loudly at load time rather than silently misbehaving later.
// ---------------------------------------------------------------------------

function $<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`popup: missing #${id}`);
  return el as T;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/**
 * Surface the active model variant in the popup header so the user can
 * always tell whether their scan just ran against the default OpenAI
 * model or their fine-tuned S3-hosted one.
 */
function renderModel(settings: Settings): void {
  const nameEl = document.getElementById('model-name');
  if (!nameEl) return;
  if (settings.model.source === 'finetuned') {
    nameEl.textContent = 'Fine-tuned (CloudFront)';
    nameEl.title =
      'Loaded from your private CloudFront distribution via Cognito-authenticated signed cookies.';
  } else {
    nameEl.textContent = 'openai/privacy-filter (default)';
    nameEl.title = 'Loaded from Hugging Face Hub';
  }
}

/**
 * Render per-category counts into the `#counts` grid. When all categories
 * are zero, show the empty-state message and leave the Undo button
 * disabled.
 */
function renderCounts(counts: Record<PiiCategory, number>): void {
  const countsEl = $('counts');
  const emptyEl = $('findings-empty');
  const undoBtn = $<HTMLButtonElement>('undo-btn');
  const totalEl = document.getElementById('findings-total');

  const total = PII_CATEGORIES.reduce((sum, c) => sum + (counts[c] ?? 0), 0);
  if (totalEl) totalEl.textContent = String(total);

  if (total === 0) {
    countsEl.style.display = 'none';
    emptyEl.style.display = '';
    undoBtn.disabled = true;
    return;
  }

  // Rebuild the grid from scratch — simpler than diffing and fast at this
  // size (8 categories max). Each row is a flex container with
  // label + pill value.
  countsEl.innerHTML = '';
  for (const category of PII_CATEGORIES) {
    const n = counts[category] ?? 0;
    if (n === 0) continue;
    const row = document.createElement('div');
    row.className = 'count-row';
    const label = document.createElement('span');
    label.className = 'label';
    label.textContent = category.replace(/_/g, ' ');
    const value = document.createElement('span');
    value.className = 'value';
    value.textContent = String(n);
    row.appendChild(label);
    row.appendChild(value);
    countsEl.appendChild(row);
  }

  countsEl.style.display = '';
  emptyEl.style.display = 'none';
  undoBtn.disabled = false;
}

/** Update the auth-status line. */
function renderAuth(signedIn: boolean, userId?: string): void {
  const text = document.getElementById('auth-text');
  const dot = document.getElementById('auth-dot');
  if (text) {
    text.textContent =
      signedIn && userId ? `Signed in as ${userId}` : 'Not signed in';
  }
  if (dot) dot.classList.toggle('on', signedIn);
  const btn = $<HTMLButtonElement>('auth-btn');
  btn.textContent = signedIn ? 'Sign out' : 'Sign in';
  btn.dataset['signedIn'] = signedIn ? '1' : '0';
}

/** Update the queue-depth footer. */
function renderQueue(size: number, paused: boolean): void {
  const el = $('queue-status');
  el.textContent = paused ? `Queue: ${size} (paused)` : `Queue: ${size}`;
}

/**
 * Map the coarse scan phase to a rough percent complete. The content
 * script emits phase pings but no fine-grained progress, so we just step
 * the bar through fixed checkpoints — enough to reassure the user that
 * something is happening.
 */
const PHASE_LABELS: Record<
  'extract' | 'chunk' | 'infer' | 'redact' | 'upload',
  { pct: number; label: string }
> = {
  extract: { pct: 10, label: 'Extracting page text…' },
  chunk: { pct: 20, label: 'Splitting into chunks…' },
  infer: { pct: 50, label: 'Running model (WebGPU)…' },
  redact: { pct: 85, label: 'Redacting findings…' },
  upload: { pct: 95, label: 'Uploading to S3…' },
};

let progressHideTimer: ReturnType<typeof setTimeout> | null = null;

/** Show the progress strip on a new `scan/progress` event. */
function renderProgress(
  phase: 'extract' | 'chunk' | 'infer' | 'redact' | 'upload',
  pct?: number,
): void {
  const mapping = PHASE_LABELS[phase];
  const effectivePct =
    typeof pct === 'number' && pct >= 0 && pct <= 1
      ? Math.round(pct * 100)
      : mapping.pct;
  $('scan-progress').style.display = '';
  $<HTMLDivElement>('progress-fill').style.width = `${effectivePct}%`;
  $('progress-label').textContent = mapping.label;

  // Cancel any pending hide; a fresh phase means work is still in flight.
  if (progressHideTimer !== null) {
    clearTimeout(progressHideTimer);
    progressHideTimer = null;
  }
}

/** Mark the scan as done: fill the bar, then fade out after a short delay. */
function finishProgress(): void {
  $<HTMLDivElement>('progress-fill').style.width = '100%';
  $('progress-label').textContent = 'Done';
  if (progressHideTimer !== null) clearTimeout(progressHideTimer);
  progressHideTimer = setTimeout(() => {
    $('scan-progress').style.display = 'none';
    $<HTMLDivElement>('progress-fill').style.width = '0%';
    progressHideTimer = null;
  }, 800);
}

/**
 * Render upload telemetry: session counts for successful and failed S3
 * puts, the live offline-queue depth, and the most recent upload/failure
 * timestamps so the user can tell at a glance whether findings are
 * actually reaching S3.
 */
function renderUpload(status: {
  uploaded: number;
  failed: number;
  queued: number;
  lastUploadAt?: string;
  lastFailureAt?: string;
  lastFailureMessage?: string;
}): void {
  $('upload-uploaded').textContent = String(status.uploaded);
  $('upload-queued').textContent = String(status.queued);
  $('upload-failed').textContent = String(status.failed);

  const lastEl = $('upload-last');
  // Prefer the most recent event (upload or failure) for the "last"
  // line. Keeps the panel compact without losing context.
  const parts: string[] = [];
  if (status.lastUploadAt !== undefined) {
    parts.push(`last upload ${formatAge(status.lastUploadAt)}`);
  }
  if (status.lastFailureAt !== undefined) {
    parts.push(`last failure ${formatAge(status.lastFailureAt)}`);
  }
  lastEl.textContent = parts.join(' · ');

  const errEl = $('upload-error');
  if (
    status.failed > 0 &&
    typeof status.lastFailureMessage === 'string' &&
    status.lastFailureMessage.length > 0
  ) {
    errEl.textContent = `Error: ${status.lastFailureMessage}`;
    errEl.style.display = '';
  } else {
    errEl.style.display = 'none';
  }
}

/**
 * Humanize a past ISO timestamp as "Xs ago" / "Xm ago" / "Xh ago".
 * The popup is a static snapshot — we don't live-update this number, so
 * a rough bucket is more honest than a precise one.
 */
function formatAge(iso: string): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return iso;
  const ageS = Math.max(0, Math.floor((Date.now() - then) / 1000));
  if (ageS < 60) return `${ageS}s ago`;
  if (ageS < 3600) return `${Math.floor(ageS / 60)}m ago`;
  return `${Math.floor(ageS / 3600)}h ago`;
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

document.addEventListener('DOMContentLoaded', () => {
  // Surface the extension version from the manifest in the footer.
  try {
    const verEl = document.getElementById('ver');
    if (verEl) verEl.textContent = chrome.runtime.getManifest().version;
  } catch {
    /* non-extension test environment */
  }
  // Default state: empty findings, not signed in, empty queue. The SW will
  // re-broadcast the current auth/queue status shortly after the popup
  // opens, so these defaults are only visible for the first few frames.
  const emptyCounts = Object.fromEntries(
    PII_CATEGORIES.map((c) => [c, 0]),
  ) as Record<PiiCategory, number>;
  renderCounts(emptyCounts);
  renderAuth(false);
  renderQueue(0, false);
  renderUpload({ uploaded: 0, failed: 0, queued: 0 });

  // Load settings to render the active model indicator immediately, then
  // keep it in sync if the user changes it from the options page while the
  // popup is open.
  loadSettings()
    .then(renderModel)
    .catch(() => {
      // Missing settings — leave the placeholder. onChange will repaint
      // when the user touches options.
    });
  onChange(renderModel);

  // "Change" button opens the options page scrolled to the model section.
  const modelChangeBtn = document.getElementById('model-change-btn');
  if (modelChangeBtn) {
    modelChangeBtn.addEventListener('click', () => {
      void chrome.runtime.openOptionsPage();
    });
  }

  // Ask the SW to re-broadcast current auth and queue status. Broadcasts
  // are edge-triggered in the SW, so without this the popup would keep
  // stale defaults until the next state change.
  void chrome.runtime.sendMessage({ type: 'status/refresh' }).catch(() => {
    /* SW may still be starting up — broadcasts arrive whenever it settles. */
  });

  // Subscribe to SW broadcasts. Every message is narrowed through the
  // shared guard before we touch its fields.
  chrome.runtime.onMessage.addListener((raw) => {
    if (!isExtensionMessage(raw)) return;
    switch (raw.type) {
      case 'scan/result': {
        // Aggregate findings by PiiCategory. Unknown categories are ignored
        // — the shared type guard already bounds `pii_category`.
        const counts = Object.fromEntries(
          PII_CATEGORIES.map((c) => [c, 0]),
        ) as Record<PiiCategory, number>;
        for (const f of raw.findings) {
          counts[f.pii_category] = (counts[f.pii_category] ?? 0) + 1;
        }
        renderCounts(counts);
        finishProgress();
        break;
      }
      case 'scan/progress': {
        renderProgress(raw.phase, raw.pct);
        break;
      }
      case 'auth/status': {
        renderAuth(raw.signedIn, raw.userId);
        break;
      }
      case 'queue/status': {
        renderQueue(raw.size, raw.paused);
        break;
      }
      case 'upload/status': {
        renderUpload(raw);
        break;
      }
      default:
        // Other message kinds (scan/request, redaction/undo, etc.) are
        // not targeted at the popup; ignore silently.
        break;
    }
  });

  // "Sign in" / "Sign out" — toggles based on current auth state which is
  // tracked via the button's data attribute (updated by renderAuth).
  // The SW doesn't reply to this message; we just fire-and-forget and
  // wait for the subsequent `auth/status` broadcast to update the UI.
  $('auth-btn').addEventListener('click', () => {
    const btn = $<HTMLButtonElement>('auth-btn');
    const signedIn = btn.dataset['signedIn'] === '1';
    const msgType = signedIn ? 'auth/signout' : 'auth/signin';
    console.log('[POPUP] auth button clicked, sending', msgType);
    void chrome.runtime.sendMessage({ type: msgType }).catch((err) => {
      console.error('[POPUP] auth sendMessage failed:', err);
    });
  });

  // "View findings in S3" — opens the S3 console for the findings bucket.
  // Bucket name and region are published by the SW at startup (see
  // service-worker.ts); we read them from storage so the popup doesn't
  // need its own env lookup. Falls back to a no-op if the SW hasn't run
  // yet (first popup open on a brand-new install before the SW booted).
  $('s3-btn').addEventListener('click', async () => {
    const { 's3-bucket': bucket, 'aws-region': region } =
      await chrome.storage.local.get(['s3-bucket', 'aws-region']);
    if (typeof bucket !== 'string' || typeof region !== 'string') {
      console.warn('[POPUP] s3-bucket/aws-region not yet published by SW');
      return;
    }
    const url = `https://s3.console.aws.amazon.com/s3/buckets/${bucket}?region=${region}&prefix=findings%2F&showversions=false`;
    void chrome.tabs.create({ url });
  });

  // "Open test page" — asks the SW to mint a signed URL from the
  // endpoint configured in Options and open it in a new tab.
  $('demo-btn').addEventListener('click', async () => {
    const msg = document.getElementById('demo-msg');
    const btn = $<HTMLButtonElement>('demo-btn');
    if (msg) {
      msg.style.display = '';
      msg.style.color = '#888';
      msg.textContent = 'Opening…';
    }
    btn.disabled = true;
    try {
      const reply = (await chrome.runtime.sendMessage({
        type: 'demo/open',
      })) as { ok?: boolean; error?: string } | undefined;
      if (msg) {
        if (reply?.ok) {
          msg.style.color = '#2a7a3a';
          msg.textContent = 'Opened in a new tab.';
          setTimeout(() => {
            if (msg.textContent === 'Opened in a new tab.') {
              msg.style.display = 'none';
            }
          }, 1500);
        } else {
          msg.style.color = '#b33';
          msg.textContent = reply?.error ?? 'Failed to open test page.';
        }
      }
    } catch (err) {
      if (msg) {
        msg.style.color = '#b33';
        msg.textContent =
          'Failed to open test page: ' +
          (err instanceof Error ? err.message : String(err));
      }
    } finally {
      btn.disabled = false;
    }
  });

  // "Scan this tab" — popup-initiated icon_click. The SW owns routing to
  // the active tab's content script.
  $('scan-btn').addEventListener('click', () => {
    // Show the progress strip immediately so the user has feedback even
    // before the CS starts emitting phase pings (which can take a second
    // while the page content script spins up).
    renderProgress('extract');
    const msg: ScanRequest = {
      type: 'scan/request',
      trigger: 'icon_click',
      timestamp: Date.now(),
    };
    void chrome.runtime.sendMessage(msg);
  });

  // "Undo redaction" — resolve active tab, then send through the SW which
  // forwards to the tab's content script. On ack, clear the counts grid.
  $('undo-btn').addEventListener('click', async () => {
    const [tab] = await chrome.tabs.query({
      active: true,
      currentWindow: true,
    });
    if (!tab?.id) return;
    const msg: UndoRequest = { type: 'redaction/undo', tabId: tab.id };
    await chrome.runtime.sendMessage(msg);
    // Reset the UI back to the empty state. The SW/CS can still push a
    // fresh scan/result later and the counts will repopulate.
    const cleared = Object.fromEntries(
      PII_CATEGORIES.map((c) => [c, 0]),
    ) as Record<PiiCategory, number>;
    renderCounts(cleared);
  });
});
