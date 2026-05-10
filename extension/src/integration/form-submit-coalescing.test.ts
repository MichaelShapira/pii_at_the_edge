/**
 * Integration test — Form-submit trigger + Enter coalescing (Task 24.4).
 *
 * Two integration angles:
 *
 *   1. The DOM-side `installScanTriggers` dispatcher fires a ScanRequest
 *      on a `submit` event and on Enter in an Editable_Field (both in the
 *      capture phase, so before default submission completes). This
 *      validates Requirement 14.8.
 *
 *   2. The pure `coalesceTimestamps` primitive — which the service worker
 *      applies to the resulting ScanRequest stream — coalesces Enter
 *      followed by `submit` within 500 ms into a single scan, and splits
 *      them into two scans when the gap exceeds 500 ms. This validates
 *      Requirement 14.10.
 */

import { describe, expect, test, vi } from 'vitest';

import {
  coalesceTimestamps,
  coalesceClusters,
} from '@content/triggers/coalesce';
import {
  installScanTriggers,
  type ScanTriggerDeps,
} from '@content/triggers/scan-trigger';
import type { ScanRequest } from '@shared/messages';
import { defaultSettings, type Settings } from '@shared/settings';

// ---------------------------------------------------------------------------
// Coalescer property checks (Req 14.10 / Property 19)
// ---------------------------------------------------------------------------

describe('Coalescing: Enter + submit within 500 ms produce one scan (Req 14.10)', () => {
  test('Enter at t=1000 and submit at t=1200 coalesce to a single cluster', () => {
    expect(coalesceTimestamps([1000, 1200], 500)).toBe(1);
    expect(coalesceClusters([1000, 1200], 500)).toEqual([[1000, 1200]]);
  });

  test('Enter at t=1000 and submit at t=1501 are separate clusters (gap > 500ms)', () => {
    expect(coalesceTimestamps([1000, 1501], 500)).toBe(2);
    expect(coalesceClusters([1000, 1501], 500)).toEqual([[1000], [1501]]);
  });

  test('boundary: exactly 500 ms gap still coalesces', () => {
    // Required by the strict `> gapMs` rule in the design.
    expect(coalesceTimestamps([1000, 1500], 500)).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// DOM trigger dispatcher (Req 14.8 / 14.4)
// ---------------------------------------------------------------------------

function makeSettings(overrides: Partial<Settings['triggers']> = {}): Settings {
  const s = defaultSettings();
  s.triggers = {
    ...s.triggers,
    // Enable both DOM-side triggers for this test.
    enter_key: true,
    form_submit: true,
    ...overrides,
  };
  return s;
}

describe('Form-submit trigger fires before default submission (Req 14.8)', () => {
  test('submit event emits a form_submit ScanRequest; Enter in input emits enter_key', () => {
    // Clean slate DOM.
    document.body.innerHTML = '';

    const form = document.createElement('form');
    form.id = 'login-form';
    const input = document.createElement('input');
    input.type = 'text';
    input.name = 'email';
    form.appendChild(input);
    document.body.appendChild(form);

    const emitted: ScanRequest[] = [];
    let t = 1000;
    const deps: ScanTriggerDeps = {
      getSettings: () => makeSettings(),
      emit: (req) => emitted.push(req),
      now: () => t,
    };
    const uninstall = installScanTriggers(deps);

    // --- 1. Enter in the input fires `enter_key` BEFORE default ------
    // Capture-phase listeners run before any bubbling submit handler and
    // before the form's default submission. We never call
    // `preventDefault()` — the event is allowed to continue, but the
    // trigger's ScanRequest is already on `emitted` by then.
    const enterEvent = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    t = 1000;
    input.dispatchEvent(enterEvent);

    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.trigger).toBe('enter_key');
    expect(emitted[0]!.timestamp).toBe(1000);

    // --- 2. form.submit() does NOT fire a submit event in jsdom ------
    // (matches browser behaviour). Dispatch the event manually to model
    // the browser's own submit dispatch for real user clicks.
    const submitEvent = new Event('submit', { bubbles: true, cancelable: true });
    t = 1200;
    form.dispatchEvent(submitEvent);

    expect(emitted).toHaveLength(2);
    expect(emitted[1]!.trigger).toBe('form_submit');
    expect(emitted[1]!.timestamp).toBe(1200);
    expect(emitted[1]!.targetFormSelector).toBe('form#login-form');

    // --- 3. Feed the timestamps through the coalescer ----------------
    // This is what the SW does per Requirement 14.10: the two per-event
    // emissions above collapse into ONE scan because they fall within
    // 500 ms of each other.
    const timestamps = emitted.map((r) => r.timestamp);
    expect(coalesceTimestamps(timestamps, 500)).toBe(1);

    uninstall();
  });

  test('disabled triggers short-circuit to no-op without detaching', () => {
    document.body.innerHTML = '';
    const form = document.createElement('form');
    const input = document.createElement('input');
    input.type = 'text';
    form.appendChild(input);
    document.body.appendChild(form);

    const emitted: ScanRequest[] = [];
    const deps: ScanTriggerDeps = {
      // Both DOM triggers disabled — handlers must still be attached but
      // must emit nothing.
      getSettings: () =>
        makeSettings({ enter_key: false, form_submit: false }),
      emit: (req) => emitted.push(req),
      now: () => 1,
    };
    const uninstall = installScanTriggers(deps);

    input.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
      }),
    );
    form.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );

    expect(emitted).toHaveLength(0);
    uninstall();
  });

  test('uninstall detaches listeners', () => {
    document.body.innerHTML = '';
    const form = document.createElement('form');
    document.body.appendChild(form);

    const emit = vi.fn<(req: ScanRequest) => void>();
    const uninstall = installScanTriggers({
      getSettings: () => makeSettings(),
      emit,
      now: () => 1,
    });

    uninstall();
    // After uninstall, dispatching events must NOT reach the handler.
    form.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    expect(emit).not.toHaveBeenCalled();
  });
});
