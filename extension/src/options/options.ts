/**
 * Options page (Settings_Panel) entry point.
 *
 * Renders the persisted {@link Settings} into form controls, writes changes
 * back on every `input`/`change` event, and keeps the form in sync when
 * settings change elsewhere (e.g., the same user editing on another device
 * via `chrome.storage.sync`).
 *
 * The page is intentionally framework-free: a small set of render/read
 * helpers translates between the DOM form state and the canonical
 * {@link Settings} shape.
 *
 * @see Requirements 2.1, 2.4, 2.6, 3.1, 3.4, 3.5, 13.1, 13.2, 14.2, 14.3, 14.7, 5.6
 */

import {
  OPERATING_POINTS,
  PII_CATEGORIES,
  type OperatingPoint,
  type PiiCategory,
} from '../shared/finding';
import {
  MASKING_CHARACTERS,
  defaultSettings,
  type MaskingCharacter,
  type Settings,
} from '../shared/settings';
import { loadSettings, onChange, saveSettings } from '../shared/settings-store';
import { isExtensionMessage } from '../shared/messages';

// ---------------------------------------------------------------------------
// Small DOM helpers
// ---------------------------------------------------------------------------

function $<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`options: missing #${id}`);
  return el as T;
}

/** Narrow helper for the repetitive checkbox lookups. */
function check(id: string): HTMLInputElement {
  return $<HTMLInputElement>(id);
}

// ---------------------------------------------------------------------------
// Categories list is built dynamically from PII_CATEGORIES so adding a new
// category only requires updating the shared tuple.
// ---------------------------------------------------------------------------

function buildCategoriesList(): void {
  const host = $('categories-list');
  host.innerHTML = '';
  for (const category of PII_CATEGORIES) {
    const label = document.createElement('label');
    label.className = 'chip';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.id = `cat-${category}`;
    cb.dataset['category'] = category;
    const span = document.createElement('span');
    span.textContent = category.replace(/_/g, ' ');
    label.appendChild(cb);
    label.appendChild(span);
    host.appendChild(label);
  }
}

// ---------------------------------------------------------------------------
// Render: Settings -> DOM form state
// ---------------------------------------------------------------------------

function render(settings: Settings): void {
  // Categories
  for (const category of PII_CATEGORIES) {
    check(`cat-${category}`).checked = settings.categories[category] === true;
  }

  // Operating point (radio group)
  for (const op of OPERATING_POINTS) {
    const radio = document.querySelector<HTMLInputElement>(
      `input[name="operatingPoint"][value="${op}"]`,
    );
    if (radio) radio.checked = settings.operatingPoint === op;
  }

  // Redaction
  check('redaction-enabled').checked = settings.redaction.enabled;
  check('also-redact-inputs').checked =
    settings.redaction.alsoRedactInputFields;
  for (const mc of MASKING_CHARACTERS) {
    const radio = document.querySelector<HTMLInputElement>(
      `input[name="maskingCharacter"][value="${mc}"]`,
    );
    if (radio) radio.checked = settings.redaction.maskingCharacter === mc;
  }

  // Triggers. icon_click is always-on; the checkbox is disabled and checked
  // via static HTML, but we still set it defensively in case the DOM was
  // reset somehow.
  check('trigger-icon_click').checked = true;
  check('trigger-enter_key').checked = settings.triggers.enter_key;
  check('trigger-context_menu').checked = settings.triggers.context_menu;
  check('trigger-keyboard_shortcut').checked =
    settings.triggers.keyboard_shortcut;
  check('trigger-form_submit').checked = settings.triggers.form_submit;

  // Upload
  check('upload-auto').checked = settings.upload.autoUpload;
  check('upload-background-scan').checked = settings.upload.backgroundScan;

  // Model source (URL is now built-in, no longer a user field)
  for (const src of ['default', 'finetuned'] as const) {
    const radio = document.querySelector<HTMLInputElement>(
      `input[name="modelSource"][value="${src}"]`,
    );
    if (radio) radio.checked = settings.model.source === src;
  }

  // Demo test page URL
  const demoInput = document.getElementById('demo-url') as HTMLInputElement | null;
  if (demoInput) demoInput.value = settings.demo.linkMintUrl;
}

// ---------------------------------------------------------------------------
// Read: DOM form state -> Settings
// ---------------------------------------------------------------------------

/**
 * Returns the selected value of a radio group constrained to the given
 * `allowed` tuple, or the provided fallback when no radio is checked or
 * the value is not in the allowed set.
 */
function readRadio<T extends string>(
  name: string,
  allowed: readonly T[],
  fallback: T,
): T {
  const el = document.querySelector<HTMLInputElement>(
    `input[name="${name}"]:checked`,
  );
  const v = el?.value;
  return v && (allowed as readonly string[]).includes(v) ? (v as T) : fallback;
}

function readForm(): Settings {
  // Start from a deep-mutable default so any unreadable field falls back
  // to its documented default rather than `undefined`.
  const next = defaultSettings();

  // Categories
  for (const category of PII_CATEGORIES) {
    next.categories[category] = check(`cat-${category}`).checked;
  }

  // Operating point
  next.operatingPoint = readRadio<OperatingPoint>(
    'operatingPoint',
    OPERATING_POINTS,
    'balanced',
  );

  // Redaction
  next.redaction.enabled = check('redaction-enabled').checked;
  next.redaction.alsoRedactInputFields = check('also-redact-inputs').checked;
  next.redaction.maskingCharacter = readRadio<MaskingCharacter>(
    'maskingCharacter',
    MASKING_CHARACTERS,
    '*',
  );

  // Triggers. icon_click stays `true` (literal-true in the type).
  next.triggers.enter_key = check('trigger-enter_key').checked;
  next.triggers.context_menu = check('trigger-context_menu').checked;
  next.triggers.keyboard_shortcut = check('trigger-keyboard_shortcut').checked;
  next.triggers.form_submit = check('trigger-form_submit').checked;

  // Upload
  next.upload.autoUpload = check('upload-auto').checked;
  next.upload.backgroundScan = check('upload-background-scan').checked;

  // Model source (URL is baked in at build time via VITE env vars)
  next.model.source = readRadio<'default' | 'finetuned'>(
    'modelSource',
    ['default', 'finetuned'] as const,
    'default',
  );
  next.model.finetunedUrl = ''; // always empty — build-time config takes over

  // Demo test page URL
  const demoInput = document.getElementById('demo-url') as HTMLInputElement | null;
  if (demoInput) next.demo.linkMintUrl = demoInput.value.trim();

  return next;
}

// ---------------------------------------------------------------------------
// Auth status rendering
// ---------------------------------------------------------------------------

function renderAuth(signedIn: boolean, userId?: string): void {
  const statusEl = document.getElementById('auth-status');
  if (statusEl) {
    statusEl.textContent =
      signedIn && userId ? `Signed in as ${userId}` : 'Not signed in';
  }
  const dot = document.getElementById('auth-dot');
  if (dot) dot.classList.toggle('on', signedIn);
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

/**
 * Guard used to suppress the re-entrant write that would otherwise occur
 * when our own `saveSettings` triggers `storage.onChanged`, which would
 * fire our `onChange` listener, which would call `render`, which would fire
 * `change` events on the updated inputs, which would call `saveSettings`
 * again, etc. While `suppressSave` is `true` the input handler skips the
 * persistence step.
 */
let suppressSave = false;

document.addEventListener('DOMContentLoaded', async () => {
  buildCategoriesList();

  const initial = await loadSettings();
  render(initial);
  renderAuth(false);

  // Single delegated input handler for the whole form. Any change writes
  // the full settings object back to storage. Simple and resilient to the
  // page adding/removing controls.
  const onInput = (): void => {
    if (suppressSave) return;
    const next = readForm();
    // Fire-and-forget; surfacing errors here would block the UI. The
    // storage layer already notifies the user on sync fallback.
    void saveSettings(next);
  };
  document.addEventListener('change', onInput);
  document.addEventListener('input', onInput);

  // Cross-device / cross-surface sync: re-render when settings change from
  // outside this page.
  onChange((next) => {
    suppressSave = true;
    try {
      render(next);
    } finally {
      suppressSave = false;
    }
  });

  // Auth broadcasts from the SW. The popup and options page both listen.
  chrome.runtime.onMessage.addListener((raw) => {
    if (!isExtensionMessage(raw)) return;
    if (raw.type === 'auth/status') {
      renderAuth(raw.signedIn, raw.userId);
    }
  });

  // Sign In / Sign Out go through the SW, which owns the PKCE flow and
  // token lifecycle (wired in task 21). The popup/options UIs do not
  // touch identity directly.
  $('signin-btn').addEventListener('click', () => {
    void chrome.runtime.sendMessage({ type: 'auth/signin' });
  });
  $('signout-btn').addEventListener('click', () => {
    void chrome.runtime.sendMessage({ type: 'auth/signout' });
  });

  // "Open test page" — asks the SW to mint a signed URL from the
  // endpoint configured in Options and open it in a new tab. The SW
  // attaches the current Cognito ID token as `Authorization`.
  const demoOpenBtn = document.getElementById(
    'demo-open-btn',
  ) as HTMLButtonElement | null;
  const demoStatus = document.getElementById('demo-status');
  const setDemoStatus = (text: string, kind?: 'ok' | 'err'): void => {
    if (!demoStatus) return;
    demoStatus.classList.remove('ok', 'err');
    if (kind) demoStatus.classList.add(kind);
    demoStatus.textContent = text;
  };
  if (demoOpenBtn) {
    demoOpenBtn.addEventListener('click', async () => {
      setDemoStatus('Opening…');
      demoOpenBtn.disabled = true;
      try {
        const reply = (await chrome.runtime.sendMessage({
          type: 'demo/open',
        })) as { type?: string; ok?: boolean; error?: string } | undefined;
        if (reply?.ok) {
          setDemoStatus('Opened in a new tab.', 'ok');
        } else {
          setDemoStatus(reply?.error ?? 'Failed to open test page.', 'err');
        }
      } catch (err) {
        setDemoStatus(
          'Failed to open test page: ' +
            (err instanceof Error ? err.message : String(err)),
          'err',
        );
      } finally {
        demoOpenBtn.disabled = false;
      }
    });
  }

  // "Test connectivity" — end-to-end probe of the fine-tuned CloudFront
  // model path. The SW walks the full chain (config / auth / signer /
  // edge / payload) and returns a per-step report.
  const modelTestBtn = document.getElementById('model-test-btn') as HTMLButtonElement | null;
  const modelTestSummary = document.getElementById('model-test-summary');
  const modelTestWrap = document.getElementById('model-test-wrap');
  const modelTestTbody = document.getElementById('model-test-tbody');
  if (modelTestBtn && modelTestSummary && modelTestWrap && modelTestTbody) {
    modelTestBtn.addEventListener('click', async () => {
      modelTestBtn.disabled = true;
      modelTestSummary.classList.remove('ok', 'err');
      modelTestSummary.textContent = 'Running checks…';
      modelTestSummary.style.display = '';
      modelTestWrap.style.display = 'none';
      modelTestTbody.innerHTML = '';

      try {
        const reply = (await chrome.runtime.sendMessage({
          type: 'model/test-connectivity',
        })) as
          | {
              type?: string;
              ok?: boolean;
              domain?: string;
              steps?: Array<{
                name: string;
                ok: boolean;
                message: string;
                durationMs?: number;
              }>;
            }
          | undefined;

        if (!reply || !Array.isArray(reply.steps) || reply.steps.length === 0) {
          modelTestSummary.classList.add('err');
          modelTestSummary.textContent =
            'No response from the service worker. Check the SW console.';
          return;
        }

        // Render each step as a table row.
        for (const step of reply.steps) {
          const tr = document.createElement('tr');
          const mk = (content: string | Node): HTMLTableCellElement => {
            const td = document.createElement('td');
            if (typeof content === 'string') td.textContent = content;
            else td.appendChild(content);
            return td;
          };
          tr.appendChild(mk(step.name));
          const mark = document.createElement('span');
          mark.className = 'trigger-badge';
          mark.textContent = step.ok ? 'OK' : 'FAIL';
          if (step.ok) {
            mark.style.background =
              'color-mix(in oklab, var(--success) 22%, transparent)';
            mark.style.color = 'var(--success)';
          } else {
            mark.style.background =
              'color-mix(in oklab, var(--danger) 22%, transparent)';
            mark.style.color = 'var(--danger)';
          }
          tr.appendChild(mk(mark));
          tr.appendChild(mk(step.message));
          tr.appendChild(
            mk(typeof step.durationMs === 'number' ? `${step.durationMs} ms` : ''),
          );
          modelTestTbody.appendChild(tr);
        }
        modelTestWrap.style.display = '';

        // Summary line.
        const domainNote = reply.domain ? ` against ${reply.domain}` : '';
        if (reply.ok) {
          modelTestSummary.classList.add('ok');
          modelTestSummary.textContent = `All checks passed${domainNote}. The fine-tuned model is ready to load.`;
        } else {
          modelTestSummary.classList.add('err');
          const firstFailure = reply.steps.find((s) => !s.ok);
          modelTestSummary.textContent =
            `Failed at step "${firstFailure?.name ?? '?'}"${domainNote}. See the detail column for the next step.`;
        }
      } catch (err) {
        modelTestSummary.classList.add('err');
        modelTestSummary.textContent =
          'Test failed to dispatch: ' + (err instanceof Error ? err.message : String(err));
      } finally {
        modelTestBtn.disabled = false;
      }
    });
  }

  // Org policies: fetch all items from the policy API and render as a
  // read-only table. Requires the user to be signed in (needs an ID token).
  $('load-policies-btn').addEventListener('click', async () => {
    const statusEl = document.getElementById('policies-status')!;
    const tableWrap = document.getElementById('policies-table-wrap')!;
    const tbody = document.getElementById('policies-tbody')!;

    statusEl.textContent = 'Loading…';
    statusEl.style.display = '';
    tableWrap.style.display = 'none';
    tbody.innerHTML = '';

    try {
      // Ask the SW for the current ID token via a status refresh, then
      // fetch the policy list directly from the API.
      const POLICY_API_URL = await getPolicyApiUrl();
      if (!POLICY_API_URL) {
        statusEl.textContent = 'Policy API not configured (POLICY_API_URL is empty in service-worker.ts).';
        return;
      }

      const idToken = await getIdToken();
      if (!idToken) {
        statusEl.textContent = 'Not signed in — please sign in first.';
        return;
      }

      // Fetch all policies by calling the API without a url filter.
      // The Lambda returns the best match for a URL; to list all we
      // call a special endpoint or fall back to a DynamoDB scan via
      // the same Lambda with url=* (returns all enabled policies).
      const res = await fetch(`${POLICY_API_URL}policy?url=__list_all__`, {
        headers: { Authorization: idToken },
      });

      if (!res.ok) {
        statusEl.textContent = `API returned ${res.status}. Check that the policy stack is deployed.`;
        return;
      }

      const data = await res.json();
      // The Lambda returns a single best-match policy. For the list view
      // we need all policies — fetch them from storage via the SW.
      const policies = Array.isArray(data) ? data : [data];

      if (policies.length === 0) {
        statusEl.textContent = 'No policies found.';
        return;
      }

      for (const p of policies) {
        const tr = document.createElement('tr');

        const details =
          p.trigger === 'accumulate'
            ? `${p.accumulateWindowMinutes ?? 5} min / ${p.accumulateMaxChars ?? 10000} chars`
            : '—';

        // Build cells via DOM APIs — avoids innerHTML and its escaping
        // concerns. The trigger badge picks up styling from the
        // `.trigger-badge` CSS class (modern options stylesheet).
        const mkCell = (content: string | Node): HTMLTableCellElement => {
          const td = document.createElement('td');
          if (typeof content === 'string') td.textContent = content;
          else td.appendChild(content);
          return td;
        };

        const urlCode = document.createElement('code');
        urlCode.textContent = p.urlPattern ?? '';
        tr.appendChild(mkCell(urlCode));

        const triggerBadge = document.createElement('span');
        triggerBadge.className = 'trigger-badge';
        triggerBadge.textContent = p.trigger ?? '';
        tr.appendChild(mkCell(triggerBadge));

        tr.appendChild(mkCell(p.enabled ? '●' : '○'));
        tr.appendChild(mkCell(details));
        tr.appendChild(mkCell(p.description ?? ''));

        tbody.appendChild(tr);
      }

      statusEl.style.display = 'none';
      tableWrap.style.display = '';
    } catch (err) {
      statusEl.classList.add('err');
      statusEl.textContent = `Error: ${
        err instanceof Error ? err.message : String(err)
      }`;
    }
  });
});

// ---------------------------------------------------------------------------
// Helpers for policy viewer
// ---------------------------------------------------------------------------

function escHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Read POLICY_API_URL from the SW's config via a background script eval. */
async function getPolicyApiUrl(): Promise<string> {
  // The SW exposes its config indirectly — we read it from the extension's
  // background page by sending a message. For now, read from a known
  // storage key that the SW writes on startup.
  const result = await chrome.storage.local.get('policy-api-url');
  return (result['policy-api-url'] as string | undefined) ?? '';
}

/** Get the current Cognito ID token from storage. */
async function getIdToken(): Promise<string | null> {
  // The token store encrypts tokens — we can't read them directly here.
  // Instead, ask the SW to return the current token via a message.
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type: 'auth/get-token' }, (response) => {
      if (chrome.runtime.lastError) { resolve(null); return; }
      resolve((response as { idToken?: string })?.idToken ?? null);
    });
  });
}
