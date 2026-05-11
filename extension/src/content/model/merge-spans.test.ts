/**
 * Tests for mergeAdjacentSpans + expandAwsCredentialSpans.
 *
 * The expansion step exists because the fine-tuned model under-predicts
 * on `aws_credentials` in structural contexts (bullet lists, INI
 * blocks, raw session tokens). It emits a short substring of the token
 * and leaves the rest unmasked. Expansion walks out to the surrounding
 * credential-like run so the mask covers the full value.
 */

import { describe, expect, test } from 'vitest';
import {
  mergeAdjacentSpans,
  expandAwsCredentialSpans,
} from './merge-spans';
import type { SpanFinding } from './privacy-filter';

function span(
  start: number,
  end: number,
  category: SpanFinding['pii_category'] = 'aws_credentials',
  text?: string,
): SpanFinding {
  return {
    pii_category: category,
    matched_text: text ?? '',
    confidence_score: 0.9,
    start,
    end,
  };
}

describe('mergeAdjacentSpans', () => {
  test('empty and single-element inputs are pass-through', () => {
    expect(mergeAdjacentSpans([], '')).toEqual([]);
    const one = [span(0, 5)];
    const out = mergeAdjacentSpans(one, 'hello world');
    expect(out).toEqual(one);
  });

  test('two adjacent same-category spans merge', () => {
    const text = 'hello world and more';
    const parts = [span(0, 5, 'private_person'), span(6, 11, 'private_person')];
    const merged = mergeAdjacentSpans(parts, text);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.start).toBe(0);
    expect(merged[0]?.end).toBe(11);
    expect(merged[0]?.matched_text).toBe('hello world');
  });

  test('different-category adjacent spans do NOT merge', () => {
    const text = 'hello world';
    const parts = [span(0, 5, 'secret'), span(6, 11, 'private_person')];
    const merged = mergeAdjacentSpans(parts, text);
    expect(merged).toHaveLength(2);
  });

  test('non-whitespace gap prevents merge', () => {
    const text = 'AKIA/ASIA';
    const parts = [span(0, 4, 'aws_credentials'), span(5, 9, 'aws_credentials')];
    const merged = mergeAdjacentSpans(parts, text);
    expect(merged).toHaveLength(2);
  });
});

describe('expandAwsCredentialSpans', () => {
  test('leaves non-aws_credentials spans untouched', () => {
    const text = 'Alice Bob';
    const s = [span(0, 5, 'private_person')];
    expect(expandAwsCredentialSpans(s, text)).toEqual(s);
  });

  test('short fragment inside a credential-like run expands to full run', () => {
    const text = 'prefix XXXXXXXXXXXXXXXXXXXX suffix';
    // model predicts only a 2-char fragment inside the credential-like run
    const fragment = span(11, 13, 'aws_credentials');
    const expanded = expandAwsCredentialSpans([fragment], text);
    expect(expanded[0]?.start).toBe(7);
    expect(expanded[0]?.end).toBe(27);
    expect(expanded[0]?.matched_text).toBe('XXXXXXXXXXXXXXXXXXXX');
  });

  test('expansion stops at whitespace', () => {
    const text = 'one AKIAEXAMPLE two';
    const frag = span(6, 8, 'aws_credentials'); // "IA" inside
    const expanded = expandAwsCredentialSpans([frag], text);
    expect(expanded[0]?.matched_text).toBe('AKIAEXAMPLE');
  });

  test('expansion covers credential alphabet including /+=', () => {
    //        0         1         2         3         4
    //        0123456789012345678901234567890123456789012345
    const text = 'secret XXXXXXXXX+XXXXX/XXXXXX=XXXXXXXXXXXXXXXXX ok';
    // Fragment in the middle of the credential-like run
    const frag = span(20, 22, 'aws_credentials');
    const expanded = expandAwsCredentialSpans([frag], text);
    expect(expanded[0]?.matched_text).toBe(
      'XXXXXXXXX+XXXXX/XXXXXX=XXXXXXXXXXXXXXXXX',
    );
  });

  test('expansion is idempotent', () => {
    const text = 'abc AKIAEXAMPLE xyz';
    const frag = span(6, 8, 'aws_credentials'); // "IA"
    const once = expandAwsCredentialSpans([frag], text);
    const twice = expandAwsCredentialSpans(once, text);
    expect(twice).toEqual(once);
  });

  test('already-covering spans are unchanged', () => {
    const text = 'prefix AKIAEXAMPLE suffix';
    const full = span(7, 18, 'aws_credentials');
    const expanded = expandAwsCredentialSpans([full], text);
    expect(expanded[0]?.start).toBe(full.start);
    expect(expanded[0]?.end).toBe(full.end);
  });

  test('spans at the start of the buffer handle the boundary', () => {
    const text = 'AKIAEXAMPLE rest';
    const frag = span(0, 2, 'aws_credentials');
    const expanded = expandAwsCredentialSpans([frag], text);
    expect(expanded[0]?.start).toBe(0);
    expect(expanded[0]?.end).toBe(11);
  });

  test('spans at the end of the buffer handle the boundary', () => {
    const text = 'rest AKIAEXAMPLE';
    const frag = span(14, 16, 'aws_credentials');
    const expanded = expandAwsCredentialSpans([frag], text);
    expect(expanded[0]?.start).toBe(5);
    expect(expanded[0]?.end).toBe(16);
  });

  test('session token with slashes stays fully covered', () => {
    const text =
      'bla XXXXXXXXXXXXXXX//////////XXXXXXXXXXX== ok';
    // Model predicts a 3-char fragment inside the slashes.
    const frag = span(25, 28, 'aws_credentials'); // somewhere in "////////"
    const expanded = expandAwsCredentialSpans([frag], text);
    expect(expanded[0]?.matched_text).toBe(
      'XXXXXXXXXXXXXXX//////////XXXXXXXXXXX==',
    );
  });

  test('two separate aws_credentials fragments separated by non-cred chars do NOT merge via expansion', () => {
    const text = 'AKIAONE and AKIATWO';
    const frags = [
      span(0, 2, 'aws_credentials'), // inside "AKIAONE"
      span(12, 14, 'aws_credentials'), // inside "AKIATWO"
    ];
    const expanded = expandAwsCredentialSpans(frags, text);
    expect(expanded).toHaveLength(2);
    expect(expanded[0]?.matched_text).toBe('AKIAONE');
    expect(expanded[1]?.matched_text).toBe('AKIATWO');
  });
});
