/**
 * Persistence layer for user-configurable {@link Settings}.
 *
 * Primary store is `chrome.storage.sync` so settings roam with the user's
 * Chrome profile. When `storage.sync` is unavailable (quota exceeded,
 * sync disabled by policy, MV3 service worker started without sync
 * access, etc.) the store transparently falls back to `storage.local` and
 * emits a one-time user-visible notification for the current runtime.
 *
 * The module is side-effect-free at import time — listeners are attached
 * lazily by {@link onChange} — so it is safe to import from the service
 * worker, content scripts, popup, and options page alike.
 *
 * @see Requirements 2.2, 2.5, 2.6, 3.2, 13.1, 14.2
 */

import {
  defaultSettings,
  isValidSettings,
  parseSettings,
  type Settings,
} from './settings';

/** Single storage key used in both `sync` and `local` areas. */
const SETTINGS_KEY = 'settings';

/** User-facing copy for the one-time sync-unavailable notification. */
const SYNC_UNAVAILABLE_TITLE = 'PII Detection — sync unavailable';
const SYNC_UNAVAILABLE_MESSAGE =
  'Settings will not sync across devices. Stored locally instead.';

/**
 * Module-level latch guarding against repeat notifications in the same
 * runtime. Reset on service-worker restart, which is acceptable — the
 * requirement is "notify the user", not "notify exactly once per install".
 */
let notified = false;

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Reads `chrome.runtime.lastError` if the API surface is present, clearing
 * the effect on the caller. Returns the message (or a generic string) when
 * an error is pending, `null` otherwise.
 */
function consumeLastError(): string | null {
  const err = chrome?.runtime?.lastError;
  if (!err) return null;
  return err.message ?? 'chrome.runtime.lastError';
}

/**
 * Awaits a storage `.get`/`.set` call in either promise or callback form.
 *
 * MV3 returns a Promise when the callback arg is omitted, but we still
 * inspect `chrome.runtime.lastError` afterwards because some builds (and
 * our test fakes) populate it alongside a resolved promise.
 */
async function storageGet(
  area: chrome.storage.StorageArea,
  key: string,
): Promise<unknown> {
  const result = (await area.get(key)) as Record<string, unknown>;
  const err = consumeLastError();
  if (err) throw new Error(err);
  return result?.[key];
}

async function storageSet(
  area: chrome.storage.StorageArea,
  key: string,
  value: Settings,
): Promise<void> {
  await area.set({ [key]: value });
  const err = consumeLastError();
  if (err) throw new Error(err);
}

/**
 * Emits a one-time notification explaining that `storage.sync` is
 * unavailable. Subsequent calls in the same runtime are no-ops.
 *
 * Uses `chrome.notifications.create` when available; otherwise falls back
 * to `console.warn`. Any `lastError` surfaced by the notifications API is
 * deliberately swallowed — we must never let the notification itself
 * break settings persistence.
 */
function notifySyncUnavailable(): void {
  if (notified) return;
  notified = true;

  const notifications = chrome?.notifications;
  if (notifications && typeof notifications.create === 'function') {
    try {
      notifications.create(
        {
          type: 'basic',
          // 1×1 transparent PNG — Chrome requires a non-empty image URL
          // and we do not yet ship an icon asset.
          iconUrl:
            'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNgAAIAAAUAAen3ZhkAAAAASUVORK5CYII=',
          title: SYNC_UNAVAILABLE_TITLE,
          message: SYNC_UNAVAILABLE_MESSAGE,
        },
        () => {
          // Swallow any lastError — see doc comment above.
          void consumeLastError();
        },
      );
      return;
    } catch {
      // fall through to console warning
    }
  }

  // eslint-disable-next-line no-console
  console.warn(`${SYNC_UNAVAILABLE_TITLE}: ${SYNC_UNAVAILABLE_MESSAGE}`);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Load the user's {@link Settings}.
 *
 * Reads from `storage.local` FIRST and falls back to `storage.sync`.
 * This ordering matters because offscreen documents and some service
 * worker contexts have restricted access to `storage.sync` — a bare
 * `storage.sync.get()` there returns an empty object rather than
 * throwing, which would mask the fact that the settings row exists in
 * sync. `storage.local` is universally reachable, and since every save
 * mirrors to BOTH areas, local is always at least as fresh as sync.
 *
 * Always resolves: on invalid or missing data a fresh default is returned
 * (see {@link parseSettings}).
 */
export async function loadSettings(): Promise<Settings> {
  let raw: unknown;
  try {
    raw = await storageGet(chrome.storage.local, SETTINGS_KEY);
  } catch {
    raw = undefined;
  }
  if (raw === undefined) {
    // Local had nothing (first run on this profile, or local got cleared).
    // Try sync as a one-shot migration source.
    try {
      raw = await storageGet(chrome.storage.sync, SETTINGS_KEY);
    } catch {
      return defaultSettings();
    }
  }
  return parseSettings(raw);
}

/**
 * Persist the given {@link Settings}.
 *
 * Writes to `storage.local` FIRST (primary store — works in every
 * context including offscreen documents). Then attempts to mirror to
 * `storage.sync` so settings roam across Chrome profiles when possible.
 * A sync-side failure is tolerated: the settings are safely persisted
 * in local and the user is notified once that cross-device sync is off.
 *
 * @throws `TypeError` when `next` is not a valid `Settings` object.
 * @throws The underlying storage error when `storage.local` itself fails.
 */
export async function saveSettings(next: Settings): Promise<void> {
  if (!isValidSettings(next)) {
    throw new TypeError('saveSettings: invalid Settings shape');
  }

  // Primary write — storage.local is universally reachable.
  await storageSet(chrome.storage.local, SETTINGS_KEY, next);

  // Mirror to storage.sync so the value roams across devices when the
  // current context has access. Silent failure (e.g. from offscreen
  // contexts, or sync-disabled profiles) surfaces a one-time notification.
  try {
    await storageSet(chrome.storage.sync, SETTINGS_KEY, next);
  } catch {
    notifySyncUnavailable();
  }
}

/**
 * Subscribe to settings changes from any storage area (sync or local) and
 * receive a fully-parsed {@link Settings} for each update.
 *
 * The returned function unsubscribes the listener. Safe to call multiple
 * times.
 */
export function onChange(listener: (next: Settings) => void): () => void {
  // Every `saveSettings` writes the same value to BOTH local and sync,
  // so `chrome.storage.onChanged` fires twice per save (once per area).
  // Coalesce identical back-to-back changes by remembering the last JSON
  // we delivered — if the next change carries the same `newValue`, it's
  // the mirror write and we skip the callback.
  let lastDeliveredJson: string | undefined;

  const handler = (
    changes: Record<string, chrome.storage.StorageChange>,
    _areaName: chrome.storage.AreaName,
  ): void => {
    const change = changes[SETTINGS_KEY];
    if (!change) return;
    const json = JSON.stringify(change.newValue);
    if (json === lastDeliveredJson) return;
    lastDeliveredJson = json;
    listener(parseSettings(change.newValue));
  };

  // `chrome.storage.onChanged` is present in the service worker, popup,
  // options page, content scripts, AND offscreen documents whenever the
  // `storage` permission is declared in the manifest. In the rare case
  // it's missing (e.g. unit tests without a Chrome stub, or an unusual
  // execution context), we return a no-op unsubscribe rather than crash.
  //
  // We log at debug level because some contexts legitimately have no
  // storage events and surfacing this as a warning clutters Chrome's
  // extension error panel (which treats console.warn as an error).
  const onChanged = chrome?.storage?.onChanged;
  if (!onChanged || typeof onChanged.addListener !== 'function') {
    // eslint-disable-next-line no-console
    console.debug(
      '[settings-store] chrome.storage.onChanged unavailable in this context; ' +
        'returning no-op onChange subscription.',
    );
    return () => {};
  }

  onChanged.addListener(handler);

  return () => {
    onChanged.removeListener(handler);
  };
}
