// TST-WAL-002 test enrolments (T-1902): the eligibility rule that answers yes only for enrolments named in configuration, outside
// production and outside a live bank binding, and only for an owner with a date of birth showing 18 or over. The rule alone; the wiring is
// proven through dispatch in member-account-handlers.test.ts.
import { describe, expect, it } from 'vitest';
import { isAdultOn, perDiemTestRule } from './per-diem-test-enrolments.ts';

const NAMED = 'abcdef00-0000-7000-8000-000000000001';
const OTHER = '00000000-0000-7000-8000-000000000002';
const NOW = new Date('2026-12-08T09:00:00Z');
const owner = (dateOfBirth?: string) => ({ firstName: 'Test', lastName: 'Owner', email: 'owner@example.test', mobile: '+14155550123', ...(dateOfBirth ? { dateOfBirth } : {}) });
const base = { enrolments: [NAMED], appEnv: 'staging' as const, crowdedBinding: 'sandbox' as const };

describe('perDiemTestRule (T-1902)', () => {
  it('no list is no rule, so the service keeps its default refusal', () => {
    expect(perDiemTestRule({ appEnv: 'staging', crowdedBinding: 'sandbox' })).toBeUndefined();
    expect(perDiemTestRule({ ...base, enrolments: [] })).toBeUndefined();
  });

  it('answers yes for a named enrolment with an adult owner, and no for any other id, exactly as spelled', async () => {
    const rule = perDiemTestRule(base)!;
    expect(await rule.eligible(NAMED)).toBe(true);
    expect(await rule.eligible(OTHER)).toBe(false);
    expect(await rule.eligible(NAMED.toUpperCase())).toBe(false);
    expect(rule.ownerEligible(owner('1990-05-05'), NOW)).toBe(true);
    expect(rule.ownerEligible(owner(), NOW)).toBe(false);
    expect(rule.ownerEligible(owner('2015-05-05'), NOW)).toBe(false);
  });

  it.each([
    ['prod', { appEnv: 'prod' as const }],
    ['no stated environment', { appEnv: undefined }],
    ['a live bank binding', { crowdedBinding: 'live' as const }],
    ['no stated bank binding', { crowdedBinding: undefined }],
  ])('the rule itself answers no under %s, whatever was wired', async (_name, o) => {
    const rule = perDiemTestRule({ ...base, ...o })!;
    expect(await rule.eligible(NAMED)).toBe(false);
    expect(rule.ownerEligible(owner('1990-05-05'), NOW)).toBe(false);
  });

  it('is 18 on the birthday, not the day before (UTC dates)', () => {
    expect(isAdultOn('2008-12-08', NOW)).toBe(true);
    expect(isAdultOn('2008-12-09', NOW)).toBe(false);
    expect(isAdultOn('2008-02-29', new Date('2026-02-28T23:00:00Z'))).toBe(false);
    expect(isAdultOn('2008-02-29', new Date('2026-03-01T00:00:00Z'))).toBe(true);
    for (const bad of [undefined, '', '1990', '1990-1-1', 'not-a-date']) expect(isAdultOn(bad, NOW), String(bad)).toBe(false);
  });
});
