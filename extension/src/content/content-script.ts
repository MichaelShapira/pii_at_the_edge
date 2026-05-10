/**
 * Content script entry point — per-tab orchestration of a scan pass.
 *
 * On module load we:
 *   1. Install the in-page Scan_Trigger listeners (`enter_key`,
 *      `form_submit`). Triggers that live in the service worker
 *      (`icon_click`, `context_menu`, `keyboard_shortcut`) are dispatched
 *      from there and arrive here as a `scan/request` message.
 *   2. Register a `chrome.runtime.onMessage` listener that handles
 *      `scan/request` (run the scan pipeline) and `redaction/undo`
 *      (pop the engine's undo stack and ack the popup).
 *
 * Per-scan pipeline:
 *   extract → chunk (128k token cap) → classify per-chunk with the
 *   PrivacyFilter (Operating_Point bias + category filter applied
 *   internally) → optional redaction (with defense-in-depth category
 *   filter) → emit a `ScanResult` with unmasked `matched_text`.
 *
 * Session state that lives for the life of the tab:
 *   - a single {@link RedactionEngine} so the Undo stack survives across
 *     scans in the same tab (Requirement 13.6);
 *   - a lazily-initialized {@link PrivacyFilter}, recreated only when the
 *     Operating_Point or enabled-category set changes between scans.
 *
 * The CS intentionally leaves `Finding.user_id` as `''`; the service
 * worker patches it with the Cognito `sub` on receipt. See TODO in
 * `service-worker.ts#handleScanResult` — neither side looks up auth
 * tokens from the other context, and only the SW holds the token set.
 *
 * @see Requirements 1.1, 1.2, 1.5, 2.3, 13.3, 13.4, 13.8, 14.9
 */

import { extractVisibleText } from '@content/dom/text-extractor';
import { chunkBySentences } from '@content/model/chunker';
import {
  PrivacyFilter,
  mapEntityToCategory,
  type SpanFinding,
} from '@content/model/privacy-filter';
import { mergeAdjacentSpans, expandAwsCredentialSpans } from '@content/model/merge-spans';
import {
  RedactionEngine,
  type RedactSpan,
} from '@content/dom/redaction-engine';
import { installScanTriggers } from '@content/triggers/scan-trigger';
import {
  PII_CATEGORIES,
  type Finding,
  type PiiCategory,
} from '@shared/finding';
import {
  isExtensionMessage,
  type ExtensionMessage,
  type ModelBackendFallback,
  type ScanProgress,
  type ScanResult,
  type UndoResult,
} from '@shared/messages';
import { loadSettings } from '@shared/settings-store';
import type { Settings } from '@shared/settings';

// ---------------------------------------------------------------------------
// Session-scoped singletons
// ---------------------------------------------------------------------------

/**
 * One RedactionEngine per tab: preserves the undo stack across multiple
 * scans so the popup's "Undo redaction" can unwind every span masked in
 * the session (Requirement 13.6).
 */
const engine = new RedactionEngine();

/**
 * Cache the model wrapper across scans. We recreate it when the user
 * changes Operating_Point or the enabled-category set so the new settings
 * propagate immediately without reloading the page; the model weights
 * themselves are cached by Transformers.js so rebuilding the wrapper is
 * cheap beyond the first call.
 */
let filter: PrivacyFilter | null = null;
let filterKey: string | null = null;

/** Latch so we only notify the SW once per CS lifetime about WASM fallback. */
let backendFallbackNotified = false;

// Install the CS-side triggers immediately. We read settings fresh inside
// every trigger handler so live toggle changes take effect without reload.
let currentSettings: Settings | null = null;
installScanTriggers({
  getSettings: () => currentSettings ?? bootstrapSettingsOrFail(),
  emit: (req) => {
    // Route through the SW so it can coalesce bursts (e.g. Enter +
    // form_submit within 500 ms) — see Property 19 / Requirement 14.10.
    void chrome.runtime.sendMessage(req).catch(() => {
      /* SW may be restarting; next trigger will retry. */
    });
  },
});

/**
 * Synchronous fallback used only on the very first trigger before the
 * async `loadSettings` has resolved. Returns a minimal never-null object
 * so the guard in `installScanTriggers` can short-circuit disabled
 * triggers; we deliberately disable both CS-side triggers until the real
 * settings arrive. (loadSettings() is kicked off below.)
 */
function bootstrapSettingsOrFail(): Settings {
  // The trigger handlers short-circuit on `triggers.<name> !== true`,
  // so returning a "nothing enabled" object is a safe no-op.
  return {
    categories: Object.fromEntries(
      PII_CATEGORIES.map((c) => [c, true]),
    ) as Record<PiiCategory, boolean>,
    operatingPoint: 'balanced',
    redaction: {
      enabled: false,
      maskingCharacter: '*',
      alsoRedactInputFields: false,
    },
    triggers: {
      icon_click: true,
      enter_key: false,
      context_menu: true,
      keyboard_shortcut: true,
      form_submit: false,
    },
    upload: {
      autoUpload: true,
      backgroundScan: false,
    },
    demo: {
      linkMintUrl: '',
    },
    model: {
      source: 'default',
      finetunedUrl: '',
    },
  };
}

// Warm the settings cache so the trigger handlers pick up the user's real
// toggles on the next physical event.
void loadSettings().then((s) => {
  currentSettings = s;
});

// ---------------------------------------------------------------------------
// Message router
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((raw, _sender, sendResponse) => {
  if (!isExtensionMessage(raw)) return false;
  const msg = raw as ExtensionMessage;

  switch (msg.type) {
    case 'scan/request': {
      console.log('[PII] scan/request received, starting scan…');
      void runScan().catch((err) => {
        console.error('[PII] content-script: scan failed', err);
      });
      return false;
    }
    case 'redaction/undo': {
      const reply: UndoResult = {
        type: 'redaction/undo-result',
        restoredCount: engine.undo(),
      };
      // Best-effort: sendResponse is synchronous for the caller, and we
      // also broadcast so a popup that used chrome.tabs.sendMessage picks
      // it up via its own onMessage listener.
      try {
        sendResponse(reply);
      } catch {
        /* channel closed */
      }
      void chrome.runtime.sendMessage(reply).catch(() => {
        /* no listener open */
      });
      return false;
    }
    default:
      return false;
  }
});

// ---------------------------------------------------------------------------
// Scan pipeline
// ---------------------------------------------------------------------------

/** Chunk size for WASM inference. Keep small to fit in WASM memory. */
const MAX_TOKENS_PER_CHUNK = 512;

/**
 * Guards against overlapping scans in the same tab. Each trigger
 * source (popup button, context menu, keyboard shortcut) has its own
 * cluster coalescer in the SW, but the SW can still end up sending
 * two `scan/request` messages for the same physical click — e.g. when
 * the first `tabs.sendMessage` fails with "Receiving end does not
 * exist", the SW injects the content script and retries. If both
 * messages actually arrive (timing-dependent), two `runScan` coroutines
 * would mutate the DOM concurrently: the second one would see
 * already-masked text and silently miss findings.
 *
 * `scanInFlight` is a per-CS-instance latch. Any runScan call that
 * races with an in-flight one drops silently.
 */
let scanInFlight = false;

/**
 * Run one full scan and post a `ScanResult` to the SW.
 *
 * Pipeline phases (announced via `scan/progress` pings): `extract` →
 * `chunk` → `infer` → `redact`.
 */
async function runScan(): Promise<void> {
  if (scanInFlight) {
    console.log('[PII] runScan: skipped — another scan is already running');
    return;
  }
  scanInFlight = true;
  try {
    await runScanInner();
  } finally {
    scanInFlight = false;
  }
}

async function runScanInner(): Promise<void> {
  console.log('[PII] runScan: starting pipeline');
  const settings = await loadSettings();
  currentSettings = settings;

  const enabledCategories = enabledCategorySet(settings);

  // --- extract ---------------------------------------------------------
  emitProgress('extract');
  const extracted = extractVisibleText();
  console.log(`[PII] extracted ${extracted.text.length} chars, ${extracted.offsets.length} nodes`);

  // --- chunk -----------------------------------------------------------
  emitProgress('chunk');
  const chunks = chunkBySentences(extracted.text, MAX_TOKENS_PER_CHUNK);
  console.log(`[PII] chunked into ${chunks.length} chunk(s)`);

  // --- infer -----------------------------------------------------------
  emitProgress('infer');
  console.log('[PII] sending text to offscreen doc for classification');

  const globalSpans: SpanFinding[] = [];
  let partial = false;
  for (const chunk of chunks) {
    try {
      const rawSpans = await new Promise<unknown[]>((resolve, reject) => {
        chrome.runtime.sendMessage(
          { type: 'offscreen/classify', text: chunk.text },
          (response) => {
            if (chrome.runtime.lastError) {
              reject(new Error(chrome.runtime.lastError.message));
              return;
            }
            if (!response || !response.ok) {
              reject(new Error(response?.error ?? 'classify failed'));
              return;
            }
            resolve(response.spans ?? []);
          },
        );
      });
      // Diagnostic: dump raw entity labels so we can see what the model
      // actually predicted before BIOES stripping / merging. Lets us
      // distinguish "model didn't predict aws_credentials" from "the
      // mapping code dropped them."
      const labelCounts: Record<string, number> = {};
      for (const raw of rawSpans) {
        const eg = (raw as { entity_group?: string }).entity_group ?? '?';
        labelCounts[eg] = (labelCounts[eg] ?? 0) + 1;
      }
      console.log('[PII] raw label counts:', JSON.stringify(labelCounts));
      const awsSamples = rawSpans
        .filter((r) =>
          /aws/i.test((r as { entity_group?: string }).entity_group ?? ''),
        )
        .slice(0, 5)
        .map((r) => {
          const s = r as { entity_group?: string; score?: number; word?: string };
          return { label: s.entity_group, score: s.score, word: s.word };
        });
      if (awsSamples.length > 0) {
        console.log('[PII] aws-labeled samples:', awsSamples);
      }

      // Expose raw model output on `window.__PII_DEBUG__` so we can
      // snapshot it from the DevTools console into a vitest fixture
      // without re-running the 2.7 GB fine-tuned model. Usage:
      //   // after a scan, in the page console:
      //   copy(JSON.stringify(window.__PII_DEBUG__, null, 2))
      // then paste into src/test-fixtures/section7.model-output.json.
      const pageWin = window as unknown as {
        __PII_DEBUG__?: {
          capturedAt: string;
          chunks: Array<{
            chunkStart: number;
            chunkText: string;
            rawSpans: unknown[];
          }>;
        };
      };
      if (pageWin.__PII_DEBUG__ === undefined) {
        pageWin.__PII_DEBUG__ = {
          capturedAt: new Date().toISOString(),
          chunks: [],
        };
      }
      pageWin.__PII_DEBUG__.chunks.push({
        chunkStart: chunk.start,
        chunkText: chunk.text,
        rawSpans,
      });

      for (const raw of rawSpans) {
        const span = raw as { entity_group?: string; score?: number; word?: string; start?: number; end?: number };
        const category = mapEntityToCategory(span.entity_group ?? '');
        if (category === null) continue;
        if (!enabledCategories.has(category)) continue;
        globalSpans.push({
          pii_category: category,
          matched_text: span.word ?? '',
          confidence_score: span.score ?? 0,
          start: (span.start ?? 0) + chunk.start,
          end: (span.end ?? 0) + chunk.start,
        });
      }
      console.log('[PII] chunk classified:', rawSpans.length, 'raw spans');
    } catch (err) {
      console.warn('[PII] chunk inference failed', err);
      partial = true;
    }
  }

  // --- merge adjacent same-category spans -----------------------------
  // Transformers.js `aggregation_strategy: 'simple'` understands BIO but
  // not BIOES. The fine-tuned model emits BIOES (B-/I-/E-/S-), so a
  // single entity like an AWS access key often surfaces as 2-4 adjacent
  // spans (B-I fragment followed by E- and/or S- singletons). Merge
  // spans of the same category that touch or are separated only by
  // whitespace so the UI and redaction engine see the full extent.
  const mergedSpans = mergeAdjacentSpans(globalSpans, extracted.text);
  // The fine-tuned model under-predicts on structural contexts (bullet
  // lists, INI blocks, raw session tokens without prefix context) — it
  // often emits a 2-3 char fragment INSIDE a 40-char credential rather
  // than the whole token. Expand every aws_credentials span out to the
  // surrounding run of credential-like characters so the mask covers
  // the full value. Model-quality gap; expansion is a pragmatic patch
  // until we retrain with those structural contexts included.
  const expandedSpans = expandAwsCredentialSpans(mergedSpans, extracted.text);
  console.log(
    `[PII] merged ${globalSpans.length} -> ${mergedSpans.length} -> ${expandedSpans.length} spans`,
  );

  // --- redact (optional) ----------------------------------------------
  // Always capture pre-mutation `matched_text`: when redaction is enabled
  // we read it back out of the engine's result; when it is not, we slice
  // the extracted text directly. Either way the value sent in
  // `ScanResult.findings[*].matched_text` is the original unmasked span
  // (Requirement 13.8).
  const matchedByKey = new Map<string, string>();
  console.log(
    `[PII] redaction pass: enabled=${settings.redaction.enabled} ` +
      `mask='${settings.redaction.maskingCharacter}' ` +
      `alsoInputs=${settings.redaction.alsoRedactInputFields} ` +
      `spans=${expandedSpans.length}`,
  );
  if (settings.redaction.enabled) {
    emitProgress('redact');
    const redactSpans: RedactSpan[] = expandedSpans.map((s) => ({
      start: s.start,
      end: s.end,
      pii_category: s.pii_category,
      matched_text: s.matched_text,
    }));
    // Spot-check the first few spans so we can see offset shape vs. the
    // length of the extracted text. If all spans have identical or
    // out-of-bounds offsets, we know the offset pipeline is the bug.
    const sample = redactSpans.slice(0, 5).map((s) => ({
      s: s.start,
      e: s.end,
      len: s.end - s.start,
      cat: s.pii_category,
      txt: (s as RedactSpan & { matched_text?: string }).matched_text?.slice(0, 30),
    }));
    console.log(
      `[PII] redact inputs: extractedLen=${extracted.text.length}`,
      'sample=',
      sample,
    );
    const result = engine.redact(extracted, redactSpans, {
      maskingCharacter: settings.redaction.maskingCharacter,
      alsoRedactInputFields: settings.redaction.alsoRedactInputFields,
      // Defense-in-depth category filter (Requirement 13.4): the
      // PrivacyFilter already drops disabled categories, but the engine
      // repeats the check so it is correct in isolation.
      enabledCategories,
    });
    console.log(
      `[PII] redaction result: requested=${redactSpans.length} ` +
        `masked=${result.redacted} skipped=${redactSpans.length - result.redacted}`,
    );
    // Per-category breakdown. When a category is 100% skipped (e.g. the
    // category flag is off or the engine never matches that label), the
    // mismatch jumps out here without needing to scan per-span warnings.
    const requestedByCat: Record<string, number> = {};
    const maskedByCat: Record<string, number> = {};
    for (const s of redactSpans) {
      requestedByCat[s.pii_category] =
        (requestedByCat[s.pii_category] ?? 0) + 1;
    }
    for (const m of result.matched) {
      maskedByCat[m.span.pii_category] =
        (maskedByCat[m.span.pii_category] ?? 0) + 1;
    }
    console.log(
      '[PII] redaction by category:',
      JSON.stringify(
        Object.fromEntries(
          Object.entries(requestedByCat).map(([c, n]) => [
            c,
            `${maskedByCat[c] ?? 0}/${n}`,
          ]),
        ),
      ),
    );
    if (result.redacted === 0 && redactSpans.length > 0) {
      console.warn(
        '[PII] redaction masked 0 spans — likely causes: ' +
          '(a) all findings land in contenteditable/input and ' +
          '"Also redact input fields" is off, ' +
          '(b) text nodes were replaced by the host app before redaction ran, ' +
          '(c) findings overlap closed Shadow DOM not reachable from the extractor.',
      );
    }
    for (const m of result.matched) {
      matchedByKey.set(spanKey(m.span.start, m.span.end), m.matchedText);
    }
  } else {
    console.log('[PII] redaction is disabled in settings; skipping');
  }

  // --- build Finding[] -------------------------------------------------
  const scanTimestamp = new Date().toISOString();
  const extensionVersion = chrome.runtime.getManifest().version;

  const findings: Finding[] = [];
  for (const s of expandedSpans) {
    // Defense-in-depth: the PrivacyFilter already filters, but repeat the
    // check so a disabled category can never escape through this seam
    // even if the filter is reused from an older settings snapshot.
    if (!enabledCategories.has(s.pii_category)) continue;

    const matchedText =
      matchedByKey.get(spanKey(s.start, s.end)) ??
      // Fallback to the model's own `matched_text` when we did not redact
      // (the extracted text can contain whitespace normalization
      // differences vs. the model's tokenized `word`, so the model's
      // value is actually the more faithful rendering of the span).
      s.matched_text;

    findings.push({
      finding_id:
        typeof crypto !== 'undefined' &&
        typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : fallbackUuid(),
      // TODO(service-worker): the SW patches `user_id` with the Cognito
      // `sub` from its own auth state before Parquet serialization. The
      // CS does not have access to tokens, so leaving this blank is
      // intentional. Matched to a TODO in `service-worker.ts`.
      user_id: '',
      scan_timestamp: scanTimestamp,
      source_url: location.href,
      page_title: document.title,
      pii_category: s.pii_category,
      matched_text: matchedText,
      confidence_score: s.confidence_score,
      operating_point: settings.operatingPoint,
      extension_version: extensionVersion,
    });
  }

  // --- post ScanResult -------------------------------------------------
  const result: ScanResult = {
    type: 'scan/result',
    findings,
    pageUrl: location.href,
    pageTitle: document.title,
    scanTimestamp,
    partial,
  };
  console.log(`[PII CS] sending scan/result to SW: ${findings.length} findings`);
  try {
    await chrome.runtime.sendMessage(result);
    console.log('[PII CS] scan/result delivered to SW');
  } catch (err) {
    console.error('[PII CS] sendMessage(scan/result) failed', err);
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function enabledCategorySet(settings: Settings): ReadonlySet<PiiCategory> {
  const s = new Set<PiiCategory>();
  for (const c of PII_CATEGORIES) {
    if (settings.categories[c]) s.add(c);
  }
  return s;
}

/** Key used to pair redaction results back to their source spans. */
function spanKey(start: number, end: number): string {
  return `${start}:${end}`;
}

/**
 * Build a key that changes whenever the settings that affect the filter
 * change. We keep the PrivacyFilter if and only if this key is unchanged
 * between scans — otherwise we rebuild so the new Operating_Point or
 * category set takes effect.
 */
function filterCacheKey(
  settings: Settings,
  enabled: ReadonlySet<PiiCategory>,
): string {
  const cats = PII_CATEGORIES.filter((c) => enabled.has(c)).join(',');
  return `${settings.operatingPoint}|${cats}`;
}

async function getOrCreateFilter(
  settings: Settings,
  enabled: ReadonlySet<PiiCategory>,
): Promise<PrivacyFilter> {
  const key = filterCacheKey(settings, enabled);
  if (filter !== null && filterKey === key) {
    return filter;
  }
  // If the only change is the operating point / enabled categories we
  // could call updateOptions on the existing instance, but rebuilding is
  // simpler and the model load is cached downstream.
  filter = new PrivacyFilter({
    operatingPoint: settings.operatingPoint,
    enabledCategories: enabled,
    onBackendFallback: () => {
      if (backendFallbackNotified) return;
      backendFallbackNotified = true;
      const msg: ModelBackendFallback = {
        type: 'model/backend-fallback',
        backend: 'wasm',
      };
      void chrome.runtime.sendMessage(msg).catch(() => {
        /* SW may be restarting */
      });
    },
  });
  await filter.initialize();
  filterKey = key;
  return filter;
}

function emitProgress(phase: ScanProgress['phase']): void {
  const msg: ScanProgress = { type: 'scan/progress', phase };
  void chrome.runtime.sendMessage(msg).catch(() => {
    /* no listener open */
  });
}

/**
 * RFC-4122 v4 UUID fallback for environments without `crypto.randomUUID`.
 * `globalThis.crypto.getRandomValues` is widely available; we only hit
 * this path in unit-test shims that stub `crypto` minimally.
 */
function fallbackUuid(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  // Version (4) and variant (10xx) bits per RFC 4122.
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');
  return (
    hex.slice(0, 8) +
    '-' +
    hex.slice(8, 12) +
    '-' +
    hex.slice(12, 16) +
    '-' +
    hex.slice(16, 20) +
    '-' +
    hex.slice(20, 32)
  );
}
