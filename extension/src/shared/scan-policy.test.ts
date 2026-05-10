/**
 * Validator + normalizer tests for `scan-policy.ts`.
 *
 * Covers the two shapes the DynamoDB row may carry:
 *   - Legacy single-string `trigger` (e.g. `"manual"`).
 *   - List-typed `trigger` (e.g. `["manual", "accumulate"]`).
 *
 * The SW's policy gate reads `policyTriggers(p)` (a Set<PolicyTrigger>);
 * this file guards that code path so a malformed row can't silently
 * turn into an empty-set "no allowed triggers" policy.
 */

import { describe, expect, test } from 'vitest';
import {
  DEFAULT_POLICY,
  isValidPolicy,
  policyTriggers,
  type ScanPolicy,
} from './scan-policy';

describe('scan-policy schema', () => {
  test('DEFAULT_POLICY passes isValidPolicy', () => {
    expect(isValidPolicy(DEFAULT_POLICY)).toBe(true);
  });

  test('legacy single-string trigger is accepted', () => {
    const p: ScanPolicy = {
      urlPattern: 'example.com',
      trigger: 'manual',
      enabled: true,
    };
    expect(isValidPolicy(p)).toBe(true);
    expect([...policyTriggers(p)]).toEqual(['manual']);
  });

  test('list-typed trigger with two kinds is accepted and normalized', () => {
    const p: ScanPolicy = {
      urlPattern: 'example.com',
      trigger: ['manual', 'accumulate'],
      enabled: true,
    };
    expect(isValidPolicy(p)).toBe(true);
    const set = policyTriggers(p);
    expect(set.has('manual')).toBe(true);
    expect(set.has('accumulate')).toBe(true);
    expect(set.has('form_submit')).toBe(false);
  });

  test('list with an unknown trigger value is rejected by validator', () => {
    const raw = {
      urlPattern: 'example.com',
      trigger: ['manual', 'nonsense'],
      enabled: true,
    };
    expect(isValidPolicy(raw)).toBe(false);
  });

  test('empty trigger list is rejected (would mean "scan nothing")', () => {
    const raw = {
      urlPattern: 'example.com',
      trigger: [],
      enabled: true,
    };
    expect(isValidPolicy(raw)).toBe(false);
  });

  test('single unknown string trigger is rejected', () => {
    const raw = {
      urlPattern: 'example.com',
      trigger: 'rubbish',
      enabled: true,
    };
    expect(isValidPolicy(raw)).toBe(false);
  });

  test('policyTriggers drops unknown members defensively', () => {
    // isValidPolicy would reject this, but we still want the normalizer
    // to return only the recognized kinds so a downstream typo-bug can't
    // trip the SW's allow-list.
    const p = {
      urlPattern: 'x',
      trigger: ['manual', 'rubbish'],
      enabled: true,
    } as unknown as ScanPolicy;
    expect([...policyTriggers(p)]).toEqual(['manual']);
  });
});
