// TST-INS-031: the join page's age check. The rule at the open and its test enrolments are per-diem-eligibility.test.ts (T-2290).
import { describe, expect, it } from 'vitest';
import { isAdultOn } from './per-diem-test-enrolments.ts';

const NOW = new Date('2026-12-08T09:00:00Z');

describe('isAdultOn', () => {
  it('is 18 on the birthday, not the day before (UTC dates)', () => {
    expect(isAdultOn('2008-12-08', NOW)).toBe(true);
    expect(isAdultOn('2008-12-09', NOW)).toBe(false);
    expect(isAdultOn('2008-02-29', new Date('2026-02-28T23:00:00Z'))).toBe(false);
    expect(isAdultOn('2008-02-29', new Date('2026-03-01T00:00:00Z'))).toBe(true);
    for (const bad of [undefined, '', '1990', '1990-1-1', 'not-a-date']) expect(isAdultOn(bad, NOW), String(bad)).toBe(false);
  });
});
