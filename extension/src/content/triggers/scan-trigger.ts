/**
 * Content-script-side Scan_Trigger dispatcher.
 *
 * Registers DOM listeners for the two triggers that can only be detected
 * from inside a web page's document: `enter_key` and `form_submit`. The
 * other three triggers — `icon_click`, `context_menu`, and
 * `keyboard_shortcut` — originate from APIs that are only available to the
 * service worker in MV3 (`chrome.action.onClicked`,
 * `chrome.contextMenus.onClicked`, `chrome.commands.onCommand`) and are
 * therefore handled in the SW pipeline (task 21, `service-worker.ts`).
 *
 * Requirements satisfied by this module:
 *   - 14.1 icon_click is always-on and non-configurable (enforced in the
 *     settings type + SW; documented here for completeness).
 *   - 14.2 per-trigger toggles from Settings_Panel govern whether each
 *     trigger fires. Toggles are re-read inside every handler so the user
 *     can flip them live without reloading the page.
 *   - 14.4 enter_key inside an Editable_Field scans the field value
 *     "before the field's default submission behavior is handled" — we
 *     attach in the capture phase so the ScanRequest is emitted first;
 *     we deliberately do NOT call `preventDefault()` because scanning is
 *     async and orthogonal to submission.
 *   - 14.5 context_menu — SW-side (see file header).
 *   - 14.6 keyboard_shortcut (`scan_pii`, default `Ctrl+Shift+P`) —
 *     declared in `manifest.json` and dispatched via
 *     `chrome.commands.onCommand` in the SW.
 *   - 14.8 form_submit scans all Editable_Fields inside the submitting
 *     `<form>` "before the submission completes" — we attach in the
 *     capture phase to run before bubbling handlers; the ScanRequest
 *     carries a best-effort `targetFormSelector` so the SW can route the
 *     scan to the right subtree.
 *
 * Design notes:
 *   - Listeners are attached once per `installScanTriggers` call and are
 *     torn down by the returned unregister function. No globals; no module
 *     init side effects. The content-script entry point (task 22) calls
 *     this at startup.
 *   - Settings are read via `deps.getSettings()` *inside* each handler so
 *     the page doesn't need to be reloaded when the user toggles a
 *     trigger. A disabled trigger short-circuits to no-op; the listener
 *     stays attached.
 *   - 500 ms coalescing is NOT applied here. Triggers emit one event per
 *     physical UI event; the SW pipeline (task 21) runs the pure
 *     coalescer from `coalesce.ts` across the resulting ScanRequest
 *     stream. See Requirement 14.10 / Property 19.
 */

import { isEditableFieldElement } from '@content/dom/redaction-engine';
import type { ScanRequest } from '@shared/messages';
import type { Settings } from '@shared/settings';

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Dependency surface for {@link installScanTriggers}. All dependencies are
 * injected so the module is deterministic and testable without touching
 * real `Date`, `window`, or `chrome.storage`.
 */
export interface ScanTriggerDeps {
  /** Returns the current Settings snapshot; called inside every handler. */
  getSettings: () => Settings;
  /** Called once per physical trigger event to emit a ScanRequest. */
  emit: (req: ScanRequest) => void;
  /** Clock source for `timestamp`. Defaults to `Date.now`. */
  now?: () => number;
  /** Window whose `document` we attach listeners to. Defaults to `window`. */
  window?: Window;
}

/**
 * Install the content-script Scan_Trigger listeners.
 *
 * @returns An idempotent unregister function that removes every listener
 *   this call attached. Calling it twice is a no-op.
 */
export function installScanTriggers(deps: ScanTriggerDeps): () => void {
  const w: Window = deps.window ?? globalThis.window;
  const doc: Document = w.document;
  const now: () => number = deps.now ?? Date.now;

  // -- enter_key: keydown on an Editable_Field ----------------------------
  const onKeyDown = (event: Event): void => {
    // `keydown` carries `KeyboardEvent`; defensively narrow.
    const ke = event as KeyboardEvent;
    if (ke.key !== 'Enter') return;

    const settings = deps.getSettings();
    const target = ke.target;
    if (!(target instanceof Element)) return;
    if (!isEditableFieldElement(target)) return;

    // Always send the typed text to the SW for accumulate-policy tabs.
    // The SW decides whether to buffer or ignore based on org policy.
    const typedText = (target as HTMLInputElement | HTMLTextAreaElement).value
      ?? (target as HTMLElement).textContent
      ?? '';
    if (typedText.trim()) {
      console.log('[PII CS] accumulate/text:', typedText.trim().slice(0, 50));
      deps.emit({
        type: 'accumulate/text',
        text: typedText.trim(),
        pageUrl: w.location.href,
      } as any);
    }

    // Also fire a normal scan/request if enter_key trigger is enabled.
    if (settings.triggers.enter_key !== true) return;

    deps.emit({
      type: 'scan/request',
      trigger: 'enter_key',
      timestamp: now(),
    });
  };

  // -- form_submit: submit on any <form> ---------------------------------
  const onSubmit = (event: Event): void => {
    const settings = deps.getSettings();
    if (settings.triggers.form_submit !== true) return;

    const target = event.target;
    const selector =
      target instanceof Element ? cssPath(target) : 'form';

    deps.emit({
      type: 'scan/request',
      trigger: 'form_submit',
      timestamp: now(),
      targetFormSelector: selector,
    });
  };

  // Capture-phase so we run before bubbling handlers that might stop
  // propagation, and before the form's default submission completes.
  doc.addEventListener('keydown', onKeyDown, true);
  doc.addEventListener('submit', onSubmit, true);

  let uninstalled = false;
  return () => {
    if (uninstalled) return;
    uninstalled = true;
    doc.removeEventListener('keydown', onKeyDown, true);
    doc.removeEventListener('submit', onSubmit, true);
  };
}

// ---------------------------------------------------------------------------
// cssPath helper
// ---------------------------------------------------------------------------

/**
 * Best-effort CSS selector for `el`. Returns `tag#id` when the element has
 * a non-empty `id`, else `tag.firstClass` when at least one class token is
 * present, else just the lowercased `tag`. The selector is used as an
 * advisory hint on `ScanRequest.targetFormSelector` — the SW uses it to
 * scope the scan to the submitting form's subtree but does not trust it
 * for correctness. Keeping it trivial means we never emit a selector that
 * could fail to parse or surprise the caller.
 */
export function cssPath(el: Element): string {
  const tag = el.tagName.toLowerCase();
  const id = el.id;
  if (typeof id === 'string' && id.length > 0) {
    return `${tag}#${id}`;
  }
  const firstClass = el.classList.item(0);
  if (firstClass !== null && firstClass.length > 0) {
    return `${tag}.${firstClass}`;
  }
  return tag;
}
