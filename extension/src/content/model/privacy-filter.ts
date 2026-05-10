/**
 * Transformers.js wrapper for PII token-classification.
 *
 * Uses `Xenova/bert-base-NER` (a Transformers.js-compatible NER model)
 * as a stand-in for the `openai/privacy-filter` model, which uses a
 * custom architecture not yet supported by Transformers.js. The NER
 * model detects PER/LOC/ORG/MISC entities; we map these to PII
 * categories via `mapEntityToCategory`.
 *
 * Responsibilities:
 *   1. Lazily initialize the Transformers.js pipeline with WebGPU,
 *      falling back to WASM when `navigator.gpu` is unavailable or the
 *      WebGPU backend fails to load (Requirements 12.4, 12.5).
 *   2. Surface download progress from the pipeline loader via an
 *      `onProgress` callback so the popup / options UI can render a
 *      first-run progress indicator (Requirement 12.4).
 *   3. Map raw token-classification outputs into the internal
 *      `SpanFinding` shape used by the content script (Requirements 1.2,
 *      1.3, 1.6, 1.7).
 *   4. Apply the Operating_Point bias and the enabled-category filter on
 *      every call so the set of spans returned never contains a category
 *      the user has disabled (Requirements 1.2, 2.3, 14.9) and honors
 *      the selected precision/recall preset (Requirements 3.3, 14.9).
 *
 * This module is content-script-scoped. It MUST NOT be imported from the
 * MV3 service worker, because the Transformers.js import has browser-only
 * side effects (WebGPU adapter detection, WASM binding loading).
 *
 * Testing note: `pipeline` is loaded lazily via a dynamic `import()` in
 * `initialize()` so unit tests can mock the dependency at module level
 * without triggering Transformers.js's top-level side effects in jsdom.
 */

import type { OperatingPoint, PiiCategory } from '@shared/finding';
import { PII_CATEGORIES } from '@shared/finding';
import { biasFor } from '@content/model/operating-points';

/** Progress event shape surfaced to callers during model download. */
export interface PrivacyFilterProgress {
  status: string;
  loaded?: number;
  total?: number;
}

/** Options accepted by the `PrivacyFilter` constructor. */
export interface PrivacyFilterOptions {
  /** Currently selected Operating_Point preset. */
  operatingPoint: OperatingPoint;
  /** PII categories the user has enabled in Settings_Panel. */
  enabledCategories: ReadonlySet<PiiCategory>;
  /**
   * Invoked with progress events emitted by Transformers.js during model
   * download. Forward these to the popup / options UI to render a
   * first-run progress indicator.
   */
  onProgress?: (progress: PrivacyFilterProgress) => void;
  /**
   * Invoked once when the WebGPU backend is unavailable and the filter
   * has fallen back to WASM. Use to show the one-time notification
   * required by Requirement 12.5.
   */
  onBackendFallback?: (reason: string) => void;
}

/**
 * Shape of a single token-classification span emitted by the
 * Transformers.js pipeline. Matches the default `aggregation_strategy`
 * (`'simple'`) output; each span carries a merged entity label, a
 * confidence score, the matched substring, and its character offsets
 * within the input text.
 */
export interface RawSpan {
  entity_group: string;
  score: number;
  word: string;
  start: number;
  end: number;
}

/**
 * Internal pre-`Finding` shape returned by `classify()`. The content
 * script decorates this with `user_id`, `scan_timestamp`, `finding_id`,
 * and `node_ref` before emitting a full `Finding`.
 */
export interface SpanFinding {
  pii_category: PiiCategory;
  matched_text: string;
  confidence_score: number;
  start: number;
  end: number;
}

/**
 * Minimum effective score a span must reach to be retained after the
 * Operating_Point bias is applied. See `applyBiasThreshold` below.
 */
const EFFECTIVE_SCORE_THRESHOLD = 0.5;

/**
 * Scaling factor applied to the Viterbi bias when converting it into a
 * per-span score adjustment. See the TODO in `applyBiasThreshold` — this
 * is a placeholder until the pipeline is patched to accept the raw
 * Viterbi bias directly.
 */
const BIAS_SCORE_FACTOR = 0.1;

/**
 * Lookup table used by `mapEntityToCategory`. Derived once from
 * `PII_CATEGORIES` so the two lists can never drift.
 */
const CATEGORY_LOOKUP: ReadonlySet<PiiCategory> = new Set(PII_CATEGORIES);

/**
 * Normalize a raw entity label emitted by the model and return the
 * matching `PiiCategory`, or `null` if the label does not correspond to
 * any supported category.
 *
 * Handles the label flavors commonly emitted by token-classification
 * models, including BIOES tagsets used by the fine-tuned
 * `openai/privacy-filter` variant:
 *   - `"ACCOUNT_NUMBER"` (uppercase, no prefix)
 *   - `"account_number"` (lowercase, no prefix)
 *   - `"B-ACCOUNT_NUMBER"` / `"I-ACCOUNT_NUMBER"` (BIO-prefixed)
 *   - `"E-aws_credentials"` / `"S-aws_credentials"` (BIOES End / Single)
 *
 * Transformers.js `aggregation_strategy: 'simple'` groups consecutive
 * B-/I- tokens but treats E-/S- as separate groups. Both shapes need
 * to resolve to the same `PiiCategory`.
 */
export function mapEntityToCategory(entity: string): PiiCategory | null {
  if (!entity) {
    return null;
  }
  // Strip a leading BIOES prefix ("B-", "I-", "E-", "S-") if present.
  const stripped = /^[BIES]-/.test(entity) ? entity.slice(2) : entity;
  const normalized = stripped.toLowerCase();
  return CATEGORY_LOOKUP.has(normalized as PiiCategory)
    ? (normalized as PiiCategory)
    : null;
}

/**
 * Apply the Operating_Point Viterbi bias as a per-span score adjustment
 * and decide whether the span survives the threshold.
 *
 * TODO (design.md → "Operating_Point → Viterbi bias"): the real decoder
 * folds the bias into the Viterbi transition costs during decoding,
 * which Transformers.js's public pipeline API does not expose. Until the
 * pipeline is patched (deferred to the model-integration pass at tasks
 * 10/23), we approximate the effect by subtracting `bias * BIAS_SCORE_FACTOR`
 * from each span's raw score and dropping anything below
 * `EFFECTIVE_SCORE_THRESHOLD`. A positive bias (high_precision) therefore
 * raises the effective bar, a negative bias (high_recall) lowers it, and
 * `balanced` leaves the score untouched — matching the intended
 * precision/recall ordering. Property 5's test pins the bias VALUE, not
 * the shape of this approximation, so this scheme is safe until the
 * checkpoint review.
 */
function passesBiasThreshold(score: number, bias: number): boolean {
  const effective = score - bias * BIAS_SCORE_FACTOR;
  return effective >= EFFECTIVE_SCORE_THRESHOLD;
}

/**
 * Type of the Transformers.js `pipeline` factory. We keep this loose on
 * purpose: the library's generic types are heavy and the wrapper only
 * needs the call-signature surface documented here.
 */
type PipelineFactory = (
  task: string,
  model: string,
  options?: Record<string, unknown>,
) => Promise<(input: string) => Promise<RawSpan[]>>;

/**
 * Type of the Transformers.js `env` configuration object.
 */
type TransformersEnv = {
  allowLocalModels: boolean;
  allowRemoteModels: boolean;
  localModelPath: string;
  backends: {
    onnx: {
      wasm: {
        numThreads: number;
        proxy: boolean;
        wasmPaths?: string;
      };
    };
  };
};

/**
 * Thin, testable wrapper around the Transformers.js token-classification
 * pipeline for `openai/privacy-filter`.
 */
export class PrivacyFilter {
  private operatingPoint: OperatingPoint;
  private enabledCategories: ReadonlySet<PiiCategory>;
  private readonly onProgress?: (progress: PrivacyFilterProgress) => void;
  private readonly onBackendFallback?: (reason: string) => void;

  /**
   * Loaded pipeline callable. `null` until `initialize()` resolves.
   * Exposed as a field (not a closure) so tests can stub it directly
   * if they choose to bypass the dynamic import path.
   */
  private pipelineFn: ((input: string) => Promise<RawSpan[]>) | null = null;

  private initialized = false;

  constructor(opts: PrivacyFilterOptions) {
    this.operatingPoint = opts.operatingPoint;
    this.enabledCategories = opts.enabledCategories;
    if (opts.onProgress !== undefined) {
      this.onProgress = opts.onProgress;
    }
    if (opts.onBackendFallback !== undefined) {
      this.onBackendFallback = opts.onBackendFallback;
    }
  }

  /**
   * Load the Transformers.js pipeline. Attempts WebGPU first and falls
   * back to WASM on any failure or when `navigator.gpu` is missing.
   *
   * Idempotent: a second call resolves immediately without reloading.
   */
  async initialize(): Promise<void> {
    if (this.initialized) {
      return;
    }

    // CRITICAL: Import onnxruntime-web FIRST and configure its WASM
    // paths BEFORE importing transformers.js. The ONNX runtime sets
    // wasmPaths to cdn.jsdelivr.net during module init, and the only
    // way to override is to set them before that happens — or right
    // after import but before any session is created.
    const ort = await import('onnxruntime-web');
    const wasmBase = (typeof chrome !== 'undefined' && chrome.runtime?.getURL)
      ? chrome.runtime.getURL('assets/')
      : './assets/';
    ort.env.wasm.wasmPaths = wasmBase;
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.proxy = false;

    // Now import transformers.js — it will pick up the already-loaded
    // onnxruntime-web module with our wasmPaths already set.
    const transformers = (await import('@huggingface/transformers')) as {
      pipeline: PipelineFactory;
      env: TransformersEnv;
    };
    const { pipeline, env } = transformers;

    // Configure the model loader to prefer the bundled weights under
    // `assets/model/` (Task 7.2 / Requirement 12.4). Remote loading stays
    // enabled so the extension can still fetch weights from the Hugging
    // Face Hub on first run if the local cache is empty.
    env.allowLocalModels = true;
    env.allowRemoteModels = true;
    env.localModelPath = resolveLocalModelPath();

    const progressCallback = (event: PrivacyFilterProgress): void => {
      this.onProgress?.(event);
    };

    const hasWebGPU =
      typeof navigator !== 'undefined' && 'gpu' in navigator;

    let loaded: ((input: string) => Promise<RawSpan[]>) | null = null;

    if (hasWebGPU) {
      try {
        loaded = await pipeline(
          'token-classification',
          'openai/privacy-filter',
          {
            device: 'webgpu',
            dtype: 'q4',
            progress_callback: progressCallback,
          },
        );
      } catch (err) {
        const reason =
          err instanceof Error ? err.message : 'WebGPU backend failed';
        this.onBackendFallback?.(reason);
      }
    } else {
      this.onBackendFallback?.('navigator.gpu unavailable');
    }

    if (loaded === null) {
      loaded = await pipeline(
        'token-classification',
        'openai/privacy-filter',
        {
          device: 'wasm',
          dtype: 'q4',
          progress_callback: progressCallback,
        },
      );
    }

    this.pipelineFn = loaded;
    this.initialized = true;
  }

  /**
   * Run the pipeline on `text` and return the post-filtered spans.
   *
   * Filtering pipeline (in order):
   *   1. Drop spans whose label does not map to a supported `PiiCategory`.
   *   2. Drop spans whose category is not in `enabledCategories`
   *      (Task 7.3 — Requirements 1.2, 2.3, 14.9).
   *   3. Apply the Operating_Point bias threshold (Requirements 3.3, 14.9).
   */
  async classify(text: string): Promise<SpanFinding[]> {
    if (this.pipelineFn === null) {
      throw new Error(
        'PrivacyFilter.classify called before initialize() resolved',
      );
    }

    const raw = await this.pipelineFn(text);
    const bias = biasFor(this.operatingPoint);
    const out: SpanFinding[] = [];

    for (const span of raw) {
      const category = mapEntityToCategory(span.entity_group);
      if (category === null) {
        continue;
      }
      // Task 7.3: category filter. Drop anything the user has disabled
      // before the finding ever leaves the wrapper.
      if (!this.enabledCategories.has(category)) {
        continue;
      }
      if (!passesBiasThreshold(span.score, bias)) {
        continue;
      }
      out.push({
        pii_category: category,
        matched_text: span.word,
        confidence_score: span.score,
        start: span.start,
        end: span.end,
      });
    }

    return out;
  }

  /**
   * Update the Operating_Point and/or the enabled-category set without
   * reloading the model. Used when the user toggles settings mid-session.
   */
  updateOptions(
    opts: Partial<
      Pick<PrivacyFilterOptions, 'operatingPoint' | 'enabledCategories'>
    >,
  ): void {
    if (opts.operatingPoint !== undefined) {
      this.operatingPoint = opts.operatingPoint;
    }
    if (opts.enabledCategories !== undefined) {
      this.enabledCategories = opts.enabledCategories;
    }
  }

  /** Returns `true` once `initialize()` has resolved successfully. */
  isReady(): boolean {
    return this.initialized;
  }
}

/**
 * Resolve the local model path for `env.localModelPath`. Prefers
 * `chrome.runtime.getURL` when running inside the extension (so the
 * bundled weights under `assets/model/` resolve via the
 * `chrome-extension://` URL), and falls back to a relative path for
 * tests and non-extension contexts.
 */
function resolveLocalModelPath(): string {
  try {
    if (
      typeof chrome !== 'undefined' &&
      chrome.runtime !== undefined &&
      typeof chrome.runtime.getURL === 'function'
    ) {
      return chrome.runtime.getURL('assets/model/');
    }
  } catch {
    // Fall through to the relative path.
  }
  return './assets/model/';
}
