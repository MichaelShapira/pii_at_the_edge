/**
 * User-configurable extension settings persisted to `chrome.storage.sync`
 * (with a `chrome.storage.local` fallback implemented in
 * `settings-store.ts`). This module is the single source of truth for the
 * settings shape, its documented defaults, and a hand-rolled validator used
 * as a safe loader in front of untrusted storage reads.
 *
 * No runtime dependencies beyond a handful of readonly tuple constants —
 * safe to import from content scripts, the service worker, the popup, and
 * the options page alike.
 *
 * @see Requirements 2.4, 3.4, 13.1, 13.2, 14.3
 */

import {
  OPERATING_POINTS,
  PII_CATEGORIES,
  type OperatingPoint,
  type PiiCategory,
} from './finding';

/**
 * Permitted Redaction masking characters. Length-preserving masking replaces
 * every character of a matched span with this glyph (see Property 14 and
 * Requirement 13.3).
 */
export const MASKING_CHARACTERS = ['*', '?'] as const;

/** Union of the two supported masking glyphs. */
export type MaskingCharacter = (typeof MASKING_CHARACTERS)[number];

/**
 * Full user-settings shape. The `triggers.icon_click` field is intentionally
 * typed as literal `true` to encode "always on, non-configurable" at the
 * type level (Requirement 14.3 / 14.1).
 */
export interface Settings {
  /** Per-category enable flags. Every `PiiCategory` key MUST be present. */
  categories: Record<PiiCategory, boolean>;
  /** Selected Operating_Point preset; drives the Viterbi bias. */
  operatingPoint: OperatingPoint;
  /** Redaction engine configuration. */
  redaction: {
    /** Master redaction toggle. Defaults to disabled (Requirement 13.1). */
    enabled: boolean;
    /** Glyph used for length-preserving masking. */
    maskingCharacter: MaskingCharacter;
    /** Opt-in for masking `<input>`/`<textarea>`/`contenteditable`. */
    alsoRedactInputFields: boolean;
  };
  /** Scan_Trigger toggles. */
  triggers: {
    /** Toolbar icon click — always on, non-configurable. */
    icon_click: true;
    /** Enter key inside an Editable_Field. */
    enter_key: boolean;
    /** Context-menu "Scan for PII" entry. */
    context_menu: boolean;
    /** Keyboard shortcut (`scan_pii` command). */
    keyboard_shortcut: boolean;
    /** `submit` event on a `<form>`. */
    form_submit: boolean;
  };
  /** Upload pipeline configuration. */
  upload: {
    /**
     * When `true`, completed scans are Parquet-serialized and uploaded
     * to S3 automatically (queued for retry if the upload fails).
     * When `false`, findings stay local — the popup still shows counts
     * but nothing leaves the browser. Defaults to `true`.
     */
     autoUpload: boolean;
    /**
     * When `true`, the extension uses org scan policies to trigger
     * background scans (navigation, accumulate). When `false`, only
     * manual scans run regardless of policy. Defaults to `false`.
     */
    backgroundScan: boolean;
  };
  /**
   * Demo / test-page configuration.
   *
   * The extension exposes an "Open test page" button in the popup and
   * options page. When clicked, the service worker fetches this URL
   * with the current Cognito ID token as the `Authorization` header and
   * treats the response as JSON `{ url }` — opening that URL in a new
   * tab. Intended to work with the CDK-deployed `GET /demo-link`
   * endpoint, but any server that returns `{ "url": "https://..." }`
   * works identically.
   */
  demo: {
    /**
     * URL of an endpoint that returns JSON `{ url: string }`. Empty
     * string means "not configured" — the UI hides the button.
     */
    linkMintUrl: string;
  };
  /**
   * Which model the offscreen document loads for inference.
   *
   * - `default`: loads `openai/privacy-filter` from the Hugging Face Hub
   *   (or the local in-extension copy if one is bundled). Works out of
   *   the box, covers the 8 base PII categories.
   * - `finetuned`: loads from `finetunedUrl` — a public S3/CloudFront URL
   *   rooted at the Transformers.js layout (i.e. the URL should point at
   *   the directory holding `config.json` + `onnx/`). Used to ship the
   *   fine-tuned variant produced by the SageMaker notebook (adds the
   *   `aws_credentials` category).
   */
  model: {
    source: 'default' | 'finetuned';
    /** Base URL for the fine-tuned model directory. Trailing slash optional. */
    finetunedUrl: string;
  };
}

/**
 * Canonical default settings.
 *
 * IMPORTANT: This object is `as const`-frozen at the type level via the
 * return type of {@link defaultSettings}. Callers that need a mutable copy
 * MUST use {@link defaultSettings}() instead of reading this constant
 * directly, otherwise they risk aliasing the shared default object.
 *
 * Defaults (per Requirements 2.4, 3.4, 13.1, 13.2, 14.3):
 * - all 8 categories enabled
 * - `operatingPoint = 'balanced'`
 * - redaction disabled, mask `*`, `alsoRedactInputFields = false`
 * - triggers: icon_click=true, enter_key=false, context_menu=true,
 *   keyboard_shortcut=true, form_submit=false
 */
export const DEFAULT_SETTINGS: Settings = Object.freeze({
  categories: Object.freeze(
    Object.fromEntries(PII_CATEGORIES.map((c) => [c, true])),
  ) as Record<PiiCategory, boolean>,
  operatingPoint: 'balanced',
  redaction: Object.freeze({
    enabled: false,
    maskingCharacter: '*',
    alsoRedactInputFields: false,
  }),
  triggers: Object.freeze({
    icon_click: true,
    enter_key: false,
    context_menu: true,
    keyboard_shortcut: true,
    form_submit: false,
  }),
  upload: Object.freeze({
    autoUpload: true,
    backgroundScan: false,
  }),
  demo: Object.freeze({
    linkMintUrl: '',
  }),
  model: Object.freeze({
    source: 'default',
    finetunedUrl: '',
  }),
}) as Settings;

/**
 * Returns a fresh, deep-mutable copy of {@link DEFAULT_SETTINGS}.
 *
 * Preferred over reading `DEFAULT_SETTINGS` directly anywhere the caller
 * intends to mutate the result (e.g., the options page form state).
 */
export function defaultSettings(): Settings {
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

// ---------------------------------------------------------------------------
// Validator
// ---------------------------------------------------------------------------

function isPlainObject(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

function hasExactKeys(obj: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(obj);
  if (own.length !== keys.length) return false;
  for (const k of keys) {
    if (!Object.prototype.hasOwnProperty.call(obj, k)) return false;
  }
  return true;
}

function isValidCategories(x: unknown): x is Record<PiiCategory, boolean> {
  if (!isPlainObject(x)) return false;
  if (!hasExactKeys(x, PII_CATEGORIES)) return false;
  for (const c of PII_CATEGORIES) {
    if (typeof x[c] !== 'boolean') return false;
  }
  return true;
}

function isValidRedaction(x: unknown): x is Settings['redaction'] {
  if (!isPlainObject(x)) return false;
  if (!hasExactKeys(x, ['enabled', 'maskingCharacter', 'alsoRedactInputFields'])) {
    return false;
  }
  if (typeof x['enabled'] !== 'boolean') return false;
  if (typeof x['alsoRedactInputFields'] !== 'boolean') return false;
  const mc = x['maskingCharacter'];
  if (typeof mc !== 'string') return false;
  if (!(MASKING_CHARACTERS as readonly string[]).includes(mc)) return false;
  return true;
}

function isValidTriggers(x: unknown): x is Settings['triggers'] {
  if (!isPlainObject(x)) return false;
  const keys = [
    'icon_click',
    'enter_key',
    'context_menu',
    'keyboard_shortcut',
    'form_submit',
  ] as const;
  if (!hasExactKeys(x, keys)) return false;
  // icon_click is a literal `true` — reject anything else so the type
  // narrowing encoded in the interface is actually sound at runtime.
  if (x['icon_click'] !== true) return false;
  if (typeof x['enter_key'] !== 'boolean') return false;
  if (typeof x['context_menu'] !== 'boolean') return false;
  if (typeof x['keyboard_shortcut'] !== 'boolean') return false;
  if (typeof x['form_submit'] !== 'boolean') return false;
  return true;
}

function isValidUpload(x: unknown): x is Settings['upload'] {
  if (!isPlainObject(x)) return false;
  if (!hasExactKeys(x, ['autoUpload', 'backgroundScan'])) return false;
  if (typeof x['autoUpload'] !== 'boolean') return false;
  if (typeof x['backgroundScan'] !== 'boolean') return false;
  return true;
}

function isValidDemo(x: unknown): x is Settings['demo'] {
  if (!isPlainObject(x)) return false;
  if (!hasExactKeys(x, ['linkMintUrl'])) return false;
  if (typeof x['linkMintUrl'] !== 'string') return false;
  return true;
}

function isValidModel(x: unknown): x is Settings['model'] {
  if (!isPlainObject(x)) return false;
  if (!hasExactKeys(x, ['source', 'finetunedUrl'])) return false;
  const source = x['source'];
  if (source !== 'default' && source !== 'finetuned') return false;
  if (typeof x['finetunedUrl'] !== 'string') return false;
  return true;
}

/**
 * Hand-rolled type guard narrowing an arbitrary value to {@link Settings}.
 *
 * Rejects any object with missing, extra, or wrong-typed keys. The check is
 * intentionally strict about `triggers.icon_click === true` so callers can
 * rely on the literal-true type at compile time.
 */
export function isValidSettings(x: unknown): x is Settings {
  if (!isPlainObject(x)) return false;
  if (
    !hasExactKeys(x, [
      'categories',
      'operatingPoint',
      'redaction',
      'triggers',
      'upload',
      'demo',
      'model',
    ])
  ) {
    return false;
  }
  if (!isValidCategories(x['categories'])) return false;
  const op = x['operatingPoint'];
  if (typeof op !== 'string') return false;
  if (!(OPERATING_POINTS as readonly string[]).includes(op)) return false;
  if (!isValidRedaction(x['redaction'])) return false;
  if (!isValidTriggers(x['triggers'])) return false;
  if (!isValidUpload(x['upload'])) return false;
  if (!isValidDemo(x['demo'])) return false;
  if (!isValidModel(x['model'])) return false;
  return true;
}

/**
 * Safe loader: returns a fresh {@link defaultSettings} clone when `raw` is
 * not a valid {@link Settings}, otherwise returns a shallow clone of `raw`
 * narrowed to `Settings` (to decouple the returned object from the storage
 * callback's internal reference).
 *
 * Nested objects (`categories`, `redaction`, `triggers`) are also shallow-
 * cloned so a caller mutating one sub-tree does not mutate the source.
 */
export function parseSettings(raw: unknown): Settings {
  // Fast path: fully-valid already.
  if (isValidSettings(raw)) {
    return {
      categories: { ...raw.categories },
      operatingPoint: raw.operatingPoint,
      redaction: { ...raw.redaction },
      triggers: { ...raw.triggers },
      upload: { ...raw.upload },
      demo: { ...raw.demo },
      model: { ...raw.model },
    };
  }
  // Forward-compat path: older installs may be missing newer categories
  // or the `demo`/`model` blocks. Backfill them with defaults rather
  // than nuking the user's existing settings.
  if (isPlainObject(raw)) {
    // Backfill any PII categories that are missing from the stored
    // Record — newer builds add categories (e.g. `aws_credentials`) and
    // users with older settings would otherwise hit the strict
    // `hasExactKeys` check and get reset to defaults.
    const storedCategories = isPlainObject(raw['categories'])
      ? (raw['categories'] as Record<string, unknown>)
      : {};
    const mergedCategories: Record<string, boolean> = {};
    for (const c of PII_CATEGORIES) {
      mergedCategories[c] =
        typeof storedCategories[c] === 'boolean'
          ? (storedCategories[c] as boolean)
          : true;
    }

    const withSidecars = {
      ...raw,
      categories: mergedCategories,
      demo: isValidDemo(raw['demo']) ? raw['demo'] : { linkMintUrl: '' },
      model: isValidModel(raw['model'])
        ? raw['model']
        : { source: 'default' as const, finetunedUrl: '' },
    };
    if (isValidSettings(withSidecars)) {
      return {
        categories: { ...withSidecars.categories },
        operatingPoint: withSidecars.operatingPoint,
        redaction: { ...withSidecars.redaction },
        triggers: { ...withSidecars.triggers },
        upload: { ...withSidecars.upload },
        demo: { ...withSidecars.demo },
        model: { ...withSidecars.model },
      };
    }
  }
  return defaultSettings();
}
