#!/usr/bin/env python3
"""Replace the infer section in content-script.ts to use offscreen messaging."""
import sys

with open('src/content/content-script.ts', 'r') as f:
    content = f.read()

START = '  // --- infer'
END = '  // --- redact'

i = content.index(START)
j = content.index(END)

new_infer = """  // --- infer -----------------------------------------------------------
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

"""

content = content[:i] + new_infer + content[j:]

with open('src/content/content-script.ts', 'w') as f:
    f.write(content)

print('Patched content-script.ts successfully')
