/**
 * Offscreen document for running the Privacy Filter model via WebGPU.
 *
 * The offscreen document has access to navigator.gpu (WebGPU), which the
 * service worker does not. The 1.5B-param MoE model requires WebGPU —
 * the WASM backend cannot handle its memory requirements.
 *
 * CRITICAL WASM PATH CONFIGURATION:
 * We set ort.env.wasm.wasmPaths as an OBJECT with only the `wasm` key.
 * If set as a string directory, the ort.webgpu.bundle bypasses its own
 * inline JS loader and tries to dynamically import() the .mjs file from
 * that directory — which the extension's CSP blocks. By setting only the
 * `wasm` key, the bundle uses its built-in JS loader and only fetches
 * the .wasm binary from our local assets.
 *
 * MODEL SELECTION:
 * The user picks a model in the options page:
 *   - `default`: loads `openai/privacy-filter` from the Hugging Face Hub.
 *   - `finetuned`: loads from a user-provided URL (e.g. the S3/CloudFront
 *     URL emitted by the SageMaker notebook's cell 38). We point
 *     Transformers.js at that root via `env.remoteHost` and use a
 *     one-component model id.
 *
 * When the user toggles between sources, the cached classifier is thrown
 * away so the next scan loads the newly-selected model.
 */

import { loadSettings, onChange } from '../shared/settings-store';
import type { Settings } from '../shared/settings';
import { parseSettings } from '../shared/settings';

// ---------------------------------------------------------------------------
// Diagnostic logging — prefix every log so we can filter in the console.
// ---------------------------------------------------------------------------
const TAG = '[PII offscreen]';
const log = (...args: unknown[]) => console.log(TAG, ...args);
const warn = (...args: unknown[]) => console.warn(TAG, ...args);
const err = (...args: unknown[]) => console.error(TAG, ...args);

log('module loading...');
log('document URL:', typeof location !== 'undefined' ? location.href : 'n/a');
log('navigator.gpu available:', typeof navigator !== 'undefined' && 'gpu' in navigator);
// Diagnostic: verify chrome.storage.onChanged is actually reachable from
// the offscreen doc. If this logs `false` or `undefined`, the settings
// change listener will silently be a no-op and options toggles won't
// invalidate the cached classifier.
log(
  'chrome.storage probe:',
  'storage=', typeof chrome?.storage,
  'onChanged=', typeof chrome?.storage?.onChanged,
  'addListener=', typeof chrome?.storage?.onChanged?.addListener,
);

// Step 1: Import and configure ONNX runtime BEFORE transformers.js
log('importing onnxruntime-web...');
import * as ort from 'onnxruntime-web';
log('onnxruntime-web imported, version:', (ort as any)?.env?.versions);

// Only set the .wasm binary path — let the bundle use its inline JS loader.
const wasmUrl = chrome.runtime.getURL('assets/ort-wasm-simd-threaded.asyncify.wasm');
log('setting ort.env.wasm.wasmPaths.wasm =', wasmUrl);
ort.env.wasm.wasmPaths = { wasm: wasmUrl };
ort.env.wasm.numThreads = 1;
ort.env.wasm.proxy = false;
log('ort.env.wasm configured:', {
  wasmPaths: ort.env.wasm.wasmPaths,
  numThreads: ort.env.wasm.numThreads,
  proxy: ort.env.wasm.proxy,
});

// Step 2: Now import transformers.js (picks up our ort config)
log('importing @huggingface/transformers...');
import { pipeline, env } from '@huggingface/transformers';
log('transformers.js imported');

env.allowLocalModels = true;
env.allowRemoteModels = true;
log('transformers env configured:', {
  allowLocalModels: env.allowLocalModels,
  allowRemoteModels: env.allowRemoteModels,
});

// Probe WebGPU adapter early so we can report the real issue if it fails.
(async () => {
  try {
    if (typeof navigator !== 'undefined' && 'gpu' in navigator) {
      const adapter = await (navigator as any).gpu.requestAdapter();
      if (adapter) {
        log('WebGPU adapter obtained:', {
          name: adapter.name ?? 'unknown',
          isFallbackAdapter: adapter.isFallbackAdapter,
        });
        try {
          const device = await adapter.requestDevice();
          log('WebGPU device obtained. Limits:', {
            maxBufferSize: device.limits?.maxBufferSize,
            maxStorageBufferBindingSize: device.limits?.maxStorageBufferBindingSize,
            maxComputeWorkgroupStorageSize: device.limits?.maxComputeWorkgroupStorageSize,
          });
        } catch (e) {
          warn('WebGPU device request failed:', e);
        }
      } else {
        warn('WebGPU adapter is null (no compatible GPU?)');
      }
    }
  } catch (e) {
    warn('WebGPU probe failed:', e);
  }
})();

// ---------------------------------------------------------------------------
// Model-source resolution
// ---------------------------------------------------------------------------

/** Resolved model spec derived from user settings. */
interface ModelSpec {
  /** Display name for telemetry / UI. */
  readonly displayName: string;
  /**
   * Transformers.js model id. For the default source this is the HF
   * repo path; for the fine-tuned source it's the basename of the URL's
   * last path segment (Transformers.js appends this to `remoteHost`).
   */
  readonly modelId: string;
  /** `env.remoteHost` override, or `undefined` to use the HF default. */
  readonly remoteHost: string | undefined;
  /** `env.remotePathTemplate` override, or `undefined` to use the HF default. */
  readonly remotePathTemplate: string | undefined;
  /** Transformers.js dtype — `fp16` for finetuned (what the notebook ships), `q4` for default. */
  readonly dtype: 'fp16' | 'q4' | 'q8';
}

/**
 * Derive a {@link ModelSpec} from the user's current model settings.
 *
 * For the `finetuned` source we target the CloudFront distribution that
 * the ModelHostingStack provisioned. The service worker mints signed
 * cookies scoped to that distribution's `/browser-model/privacy-filter-ft-v2/*`
 * path, plants them via `chrome.cookies.set`, and Transformers.js picks
 * them up automatically on credentialed fetches.
 *
 * The CloudFront domain + signer API URL come from build-time env vars
 * (`VITE_MODEL_CLOUDFRONT_DOMAIN`, `VITE_MODEL_SIGNER_API_URL` — read by
 * the SW, not by this offscreen doc). We send a `model/prepare` message
 * to the SW which returns the CloudFront domain, and we construct the
 * model URL from there.
 */
async function resolveModelSpec(settings: Settings): Promise<ModelSpec> {
  log(
    'resolveModelSpec: source=', settings.model.source,
    'finetunedUrl=', settings.model.finetunedUrl ? 'set' : 'empty',
  );
  // Low-level probe — confirms what chrome.storage.local actually holds
  // in the offscreen context. If `settings` is missing here but the
  // Options page saved it, the two contexts are not sharing the same
  // storage area, and we should route through a SW message instead.
  try {
    const raw = await chrome.storage?.local?.get?.('settings');
    log('storage.local probe: settings=', raw?.['settings'] ?? '(absent)');
    const allKeys = Object.keys(await chrome.storage?.local?.get?.(null) ?? {});
    log('storage.local all keys:', allKeys);
  } catch (e) {
    warn('storage.local probe failed:', e);
  }
  if (settings.model.source !== 'finetuned') {
    log('resolveModelSpec: source is NOT finetuned, returning DEFAULT_SPEC');
    return DEFAULT_SPEC;
  }

  // Ask the SW to mint signed cookies. It's the one with access to the
  // Cognito token store and the build-time signer URL.
  const prepareMsg = { type: 'model/prepare' as const, ttlSeconds: 3600 };
  let prepareResult: {
    type?: string;
    ok?: boolean;
    domain?: string;
    expires?: number;
    error?: string;
  };
  try {
    prepareResult = (await chrome.runtime.sendMessage(prepareMsg)) ?? {};
    log('model/prepare response:', prepareResult);
  } catch (e) {
    warn('model/prepare round-trip failed:', e);
    return DEFAULT_SPEC;
  }

  if (!prepareResult.ok || !prepareResult.domain) {
    warn(
      'finetuned selected but cookie prep failed, falling back to default:',
      prepareResult.error ?? '(no error message)',
    );
    return DEFAULT_SPEC;
  }

  log(
    `signed cookies planted on ${prepareResult.domain}, expires in`,
    prepareResult.expires
      ? `${prepareResult.expires - Math.floor(Date.now() / 1000)}s`
      : 'unknown',
  );

  // Transformers.js builds URLs as `remoteHost + modelId + '/' + filename`.
  // We pick `modelId = 'privacy-filter-ft-v2'` and set remoteHost to the
  // CloudFront distribution's `browser-model/` root so the final URLs
  // land at https://<cf>/browser-model/privacy-filter-ft-v2/config.json
  // etc.
  //
  // The `-v2` suffix is a cache-buster. Transformers.js keys its
  // Cache Storage entries by URL, and the browser Cache Storage API
  // survives extension Remove + Load cycles. Bumping the model id
  // (distinct URL) guarantees fresh fetches when we republish the
  // model under a new layout (e.g. dot → underscore rename, single
  // external-data blob → chunked). Bump the suffix to `-v3`, `-v4`,
  // etc. on the next incompatible republish.
  return {
    displayName: 'Fine-tuned (CloudFront)',
    modelId: 'privacy-filter-ft-v2',
    remoteHost: `https://${prepareResult.domain}/browser-model/`,
    remotePathTemplate: '{model}/',
    dtype: 'fp16',
  };
}

const DEFAULT_SPEC: ModelSpec = {
  displayName: 'openai/privacy-filter (default)',
  modelId: 'openai/privacy-filter',
  remoteHost: undefined,
  remotePathTemplate: undefined,
  dtype: 'q4',
};

/** Apply a {@link ModelSpec} to the Transformers.js env. */
function applyModelSpec(spec: ModelSpec): void {
  // Transformers.js reads env.remoteHost at call-time, so we just mutate
  // the module-scoped singleton. For the default source we restore the
  // HF defaults so we don't leak a previous finetuned configuration.
  const ANY_ENV = env as unknown as {
    remoteHost?: string;
    remotePathTemplate?: string;
  };
  if (spec.remoteHost !== undefined) {
    ANY_ENV.remoteHost = spec.remoteHost;
  } else {
    // `delete` would leave undefined; assigning the HF default is safer.
    ANY_ENV.remoteHost = 'https://huggingface.co/';
  }
  if (spec.remotePathTemplate !== undefined) {
    ANY_ENV.remotePathTemplate = spec.remotePathTemplate;
  } else {
    ANY_ENV.remotePathTemplate = '{model}/resolve/{revision}/';
  }
  log('applied model spec:', {
    displayName: spec.displayName,
    modelId: spec.modelId,
    remoteHost: ANY_ENV.remoteHost,
    remotePathTemplate: ANY_ENV.remotePathTemplate,
    dtype: spec.dtype,
  });
}

// ---------------------------------------------------------------------------
// Classifier cache — invalidated when the user switches models.
// ---------------------------------------------------------------------------

let classifierPromise: Promise<any> | null = null;
/** Tracks the spec the current classifierPromise was built from. */
let cachedSpecKey: string | null = null;

function specKey(spec: ModelSpec): string {
  return `${spec.modelId}|${spec.remoteHost ?? ''}|${spec.dtype}`;
}

async function getClassifier(spec: ModelSpec) {
  const key = specKey(spec);
  if (classifierPromise && cachedSpecKey === key) {
    return classifierPromise;
  }
  // Invalidate any stale classifier. We can't "unload" Transformers.js
  // models directly, but dropping the reference lets GC collect it once
  // the next load completes.
  classifierPromise = null;
  cachedSpecKey = key;

  applyModelSpec(spec);

  const hasWebGPU = typeof navigator !== 'undefined' && 'gpu' in navigator;

  classifierPromise = (async () => {
    if (hasWebGPU) {
      try {
        log(`loading model with WebGPU (${spec.displayName}, dtype=${spec.dtype})...`);
        const t0 = performance.now();
        const cls = await pipeline('token-classification', spec.modelId, {
          dtype: spec.dtype,
          device: 'webgpu',
          progress_callback: (p: any) => {
            if (
              p.status === 'progress' &&
              typeof p.loaded === 'number' &&
              typeof p.total === 'number'
            ) {
              const pct = ((p.loaded / p.total) * 100).toFixed(1);
              log(`  load progress: ${p.file ?? '?'} ${pct}% (${p.loaded}/${p.total})`);
            } else {
              log('  load event:', p.status, p.file ?? '');
            }
          },
        });
        log(`model loaded via WebGPU in ${(performance.now() - t0).toFixed(0)}ms`);
        return cls;
      } catch (e) {
        warn('WebGPU pipeline creation failed, will try WASM fallback:', e);
        if (e instanceof Error) {
          warn('  error name:', e.name);
          warn('  error message:', e.message);
          warn('  error stack:', e.stack);
        }
      }
    } else {
      warn('WebGPU unavailable, using WASM');
    }

    // Fallback to WASM (will likely OOM on this model, but try anyway)
    log(`loading model with WASM fallback (${spec.displayName}, dtype=${spec.dtype})...`);
    const t0 = performance.now();
    const cls = await pipeline('token-classification', spec.modelId, {
      dtype: spec.dtype,
      device: 'wasm',
      progress_callback: (p: any) => {
        if (
          p.status === 'progress' &&
          typeof p.loaded === 'number' &&
          typeof p.total === 'number'
        ) {
          const pct = ((p.loaded / p.total) * 100).toFixed(1);
          log(`  load progress: ${p.file ?? '?'} ${pct}%`);
        } else {
          log('  load event:', p.status, p.file ?? '');
        }
      },
    });
    log(`model loaded via WASM in ${(performance.now() - t0).toFixed(0)}ms`);
    return cls;
  })();

  return classifierPromise;
}

// ---------------------------------------------------------------------------
// Settings wiring
// ---------------------------------------------------------------------------

/**
 * Fetch the current user settings via the service worker.
 *
 * Offscreen documents cannot reliably read `chrome.storage` — we've
 * observed `chrome.storage.local.get(null)` returning an empty object
 * in this context while the SW's identical call returns 6 keys. The SW
 * is the only context that reliably has storage access, so the offscreen
 * round-trips through a `settings/get` message. Falls back to
 * `defaultSettings()` (from the shared parser) on any failure.
 */
async function loadSettingsViaSW(): Promise<Settings> {
  try {
    const response = (await chrome.runtime.sendMessage({
      type: 'settings/get',
    })) as { ok?: boolean; settings?: unknown; error?: string } | undefined;
    if (response?.ok) {
      return parseSettings(response.settings);
    }
    warn('settings/get returned not-ok:', response?.error ?? '(no error)');
  } catch (e) {
    warn('settings/get round-trip failed:', e);
  }
  // Fallback: try the direct storage path (may return defaults).
  return loadSettings();
}

let currentSpec: ModelSpec = DEFAULT_SPEC;

(async () => {
  try {
    const initial = await loadSettingsViaSW();
    currentSpec = await resolveModelSpec(initial);
    log('initial model spec:', currentSpec.displayName, currentSpec.modelId);
  } catch (e) {
    warn('initial settings load failed; using default model spec:', e);
  }
})();

// When the user switches model source in options, invalidate the cached
// classifier so the next scan picks up the new one. We don't re-prepare
// signed cookies here — that happens lazily inside `getClassifier` right
// before the model load, so we always get fresh cookies regardless of
// how long the options page has been open.
onChange((next) => {
  // Detect the current source from the cached spec. `DEFAULT_SPEC` has
  // a HuggingFace model id starting with `openai/`; the finetuned path
  // uses a bare model id.
  const currentSource: 'default' | 'finetuned' =
    currentSpec.modelId.startsWith('openai/') ? 'default' : 'finetuned';
  if (next.model.source === currentSource) {
    return; // no-op
  }
  log('model source changed in settings — invalidating classifier');
  classifierPromise = null;
  cachedSpecKey = null;
  // Kick off a resolve in the background so the next scan uses it.
  void resolveModelSpec(next).then((newSpec) => {
    currentSpec = newSpec;
    log('new model spec staged:', newSpec.displayName, newSpec.modelId);
  });
});

// ---------------------------------------------------------------------------
// Message handlers
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  // Classification.
  if (msg?.type === 'offscreen/classify') {
    (async () => {
      try {
        // Always re-resolve before a scan so we get fresh signed cookies
        // for the fine-tuned CloudFront path; the SW knows whether the
        // existing cookies are still valid and will no-op if so.
        const latest = await loadSettingsViaSW();
        const spec = await resolveModelSpec(latest);
        if (specKey(spec) !== specKey(currentSpec)) {
          log(`model spec refreshed pre-scan: ${currentSpec.displayName} → ${spec.displayName}`);
          currentSpec = spec;
          classifierPromise = null;
          cachedSpecKey = null;
        }

        log(`classify request: ${msg.text?.length ?? 0} chars (${currentSpec.displayName})`);
        const classifier = await getClassifier(currentSpec);
        log('running inference...');
        const t0 = performance.now();
        const results = await classifier(msg.text, {
          aggregation_strategy: 'simple',
        });
        const dt = (performance.now() - t0).toFixed(0);
        log(`inference done in ${dt}ms, found ${results.length} spans`);
        sendResponse({ ok: true, spans: results });
      } catch (e: unknown) {
        const message = e instanceof Error ? e.message : String(e);
        err('classify error:', message);
        if (e instanceof Error) {
          err('  name:', e.name);
          err('  stack:', e.stack);
        }
        sendResponse({ ok: false, error: message });
      }
    })();
    return true;
  }

  // Status query — the SW uses this to broadcast the active model to UI
  // surfaces (popup, options) so the user always knows which model is
  // running.
  if (msg?.type === 'offscreen/model-status') {
    sendResponse({
      ok: true,
      displayName: currentSpec.displayName,
      modelId: currentSpec.modelId,
      source:
        currentSpec === DEFAULT_SPEC ||
        currentSpec.modelId === DEFAULT_SPEC.modelId
          ? 'default'
          : 'finetuned',
      dtype: currentSpec.dtype,
    });
    return false;
  }

  return false;
});

log('ready — listening for offscreen/classify messages');
