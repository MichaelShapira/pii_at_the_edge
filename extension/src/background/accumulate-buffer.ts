/**
 * Per-tab text accumulator for the "accumulate" scan trigger.
 *
 * Chat apps (WhatsApp, Slack) send messages on every Enter press.
 * Instead of scanning on each keypress, we buffer the typed text and
 * flush (trigger a scan) when either:
 *   - The inactivity timer expires (accumulateWindowMinutes)
 *   - The buffer reaches accumulateMaxChars
 *
 * Each tab has its own buffer so conversations in different tabs don't
 * interfere. Buffers are cleared on tab navigation.
 */

export interface AccumulateConfig {
  windowMs: number;
  maxChars: number;
}

interface TabBuffer {
  text: string;
  timerId: ReturnType<typeof setTimeout> | null;
  config: AccumulateConfig;
  onFlush: (text: string) => void;
}

const buffers = new Map<number, TabBuffer>();

/**
 * Append `text` to the accumulate buffer for `tabId`. If the buffer
 * exceeds `maxChars` or the inactivity timer fires, `onFlush` is called
 * with the accumulated text and the buffer is cleared.
 */
export function appendToBuffer(
  tabId: number,
  text: string,
  config: AccumulateConfig,
  onFlush: (text: string) => void,
): void {
  let buf = buffers.get(tabId);
  if (!buf) {
    buf = { text: '', timerId: null, config, onFlush };
    buffers.set(tabId, buf);
  }

  buf.text += (buf.text ? '\n' : '') + text;
  buf.onFlush = onFlush;
  buf.config = config;

  // Reset the inactivity timer.
  if (buf.timerId !== null) clearTimeout(buf.timerId);
  buf.timerId = setTimeout(() => flushBuffer(tabId), config.windowMs);

  // Flush immediately if buffer is full.
  if (buf.text.length >= config.maxChars) {
    flushBuffer(tabId);
  }
}

/** Flush and clear the buffer for `tabId`. */
export function flushBuffer(tabId: number): void {
  const buf = buffers.get(tabId);
  if (!buf || !buf.text) return;
  if (buf.timerId !== null) {
    clearTimeout(buf.timerId);
    buf.timerId = null;
  }
  const text = buf.text;
  buf.text = '';
  console.log(`[accumulate] flushing ${text.length} chars for tab ${tabId}`);
  buf.onFlush(text);
}

/** Clear the buffer for `tabId` without flushing (e.g., on navigation). */
export function clearBuffer(tabId: number): void {
  const buf = buffers.get(tabId);
  if (!buf) return;
  if (buf.timerId !== null) clearTimeout(buf.timerId);
  buffers.delete(tabId);
}

/** Clear every tab's buffer (e.g., when the user disables background scanning). */
export function clearAllBuffers(): void {
  for (const buf of buffers.values()) {
    if (buf.timerId !== null) clearTimeout(buf.timerId);
  }
  buffers.clear();
}
