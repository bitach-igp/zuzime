// TST-WAL-002 (T-2290): who a per-diem is opened for. The rule alone; the wiring is proven through dispatch in member-account-handlers.test.ts.
import { describe, expect, it } from 'vitest';
import { ADULT_AGE, isAtLeast, MIN_HOLDER_AGE, perDiemEligibility, type PerDiemEligibilityOptions } from './per-diem-eligibility.ts';

const NAMED = 'abcdef00-0000-7000-8000-000000000001';
const OTHER = '00000000-0000-7000-8000-000000000002';
const NOW = new Date('2026-12-08T09:00:00Z');
const ADULT = '1990-05-05';
const HOLDER_16 = '2010-12-08';
const staging = { appEnv: 'staging', crowdedBinding: 'sandbox' } as const;
const owner = (dateOfBirth?: string) => ({ firstName: 'Test', lastName: 'Owner', email: 'owner@example.test', mobile: '+14155550123', ...(dateOfBirth !== undefined ? { dateOfBirth } : {}) });
const answer = (dateOfBirth: string | undefined, o: PerDiemEligibilityOptions = staging, now = NOW, id = OTHER) => perDiemEligibility(o).ownerEligible(id, owner(dateOfBirth), now);

describe('isAtLeast (T-2290)', () => {
  it('the ages are 14 and 18', () => expect([MIN_HOLDER_AGE, ADULT_AGE]).toEqual([14, 18]));

  it.each([
    [18, '2008-12-08', '2008-12-09'],
    [14, '2012-12-08', '2012-12-09'],
  ])('%i on the birthday, from the first to the last instant of the UTC day, and not on the day before', (years, today, tomorrow) => {
    for (const at of ['2026-12-08T00:00:00.000Z', '2026-12-08T23:59:59.999Z']) {
      expect(isAtLeast(today, years, new Date(at)), at).toBe(true);
      expect(isAtLeast(tomorrow, years, new Date(at)), at).toBe(false);
    }
    expect(isAtLeast(today, years, new Date('2026-12-07T23:59:59.999Z'))).toBe(false);
  });

  it.each([
    [18, '2008-02-29'],
    [14, '2012-02-29'],
  ])('born on 29 February: %i on 1 March of a year that has no such day', (years, born) => {
    expect(isAtLeast(born, years, new Date('2026-02-28T23:59:59.999Z'))).toBe(false);
    expect(isAtLeast(born, years, new Date('2026-03-01T00:00:00.000Z'))).toBe(true);
  });

  it('read on 29 February: born on 28 February is old enough, on 1 March is not', () => {
    const leap = new Date('2028-02-29T12:00:00Z');
    expect(isAtLeast('2010-02-28', 18, leap)).toBe(true);
    expect(isAtLeast('2010-03-01', 18, leap)).toBe(false);
  });

  it.each([undefined, '', '1990', '1990-1-1', 'not-a-date', '1990-13-01', '1990-02-30', '0000-01-01', '1899-12-31', ' 1990-05-05', '1990-05-05\n', '2027-01-01', '9999-12-31'])('%j is no age at all', (bad) => {
    expect(isAtLeast(bad, 14, NOW)).toBe(false);
  });
});

describe('perDiemEligibility: the holder (T-2290)', () => {
  it('admits 18 on the birthday; the day before needs a consent', async () => {
    expect(await answer('2008-12-08')).toBe('admitted');
    expect(await answer('2008-12-09')).toBe('guardian_consent_required');
  });

  it('14 on the birthday needs a consent; the day before is under the minimum, whatever is recorded', async () => {
    const consented = { ...staging, guardianConsent: async () => true };
    expect(await answer('2012-12-08')).toBe('guardian_consent_required');
    expect(await answer('2012-12-08', consented)).toBe('admitted');
    expect(await answer('2012-12-09')).toBe('under_minimum_age');
    expect(await answer('2012-12-09', consented)).toBe('under_minimum_age');
  });

  it.each([undefined, '', 'not-a-date', '1990-02-30', '2026-12-09', '2090-01-01'])('a date of birth of %j is asked for, with or without a consent', async (bad) => {
    expect(await answer(bad)).toBe('date_of_birth_required');
    expect(await answer(bad, { ...staging, guardianConsent: async () => true })).toBe('date_of_birth_required');
  });

  it('14 to 17: only a recorded consent for this enrolment admits; none, a no, an unknown answer and an error refuse', async () => {
    const asked: string[] = [];
    const only = async (id: string) => (asked.push(id), id === NAMED);
    expect(await answer(HOLDER_16, { ...staging, guardianConsent: only }, NOW, NAMED)).toBe('admitted');
    expect(await answer(HOLDER_16, { ...staging, guardianConsent: only }, NOW, OTHER)).toBe('guardian_consent_required');
    expect(asked).toEqual([NAMED, OTHER]);
    for (const guardianConsent of [
      undefined,
      async () => false,
      async () => undefined as unknown as boolean,
      async () => 'withdrawn' as unknown as boolean,
      async () => ({}) as unknown as boolean,
      async () => Promise.reject(new Error('unavailable')),
      () => { throw new Error('unavailable'); },
    ]) expect(await answer(HOLDER_16, { ...staging, guardianConsent })).toBe('guardian_consent_required');
  });

  it('an adult is not asked about', async () => {
    expect(await answer(ADULT, { ...staging, guardianConsent: async () => Promise.reject(new Error('unavailable')) })).toBe('admitted');
  });
});

describe('perDiemEligibility: the environment, the bank binding and the named list (T-2290, T-1902)', () => {
  const pairs = (['development', 'test', 'preview', 'staging', 'prod', undefined] as const).flatMap((appEnv) => (['sandbox', 'live', undefined] as const).map((crowdedBinding) => ({ appEnv, crowdedBinding })));
  it.each(pairs)('$appEnv with $crowdedBinding', async (o) => {
    const agrees = o.appEnv === 'prod' ? o.crowdedBinding === 'live' : o.appEnv !== undefined && o.crowdedBinding === 'sandbox';
    expect(await perDiemEligibility(o).eligible(OTHER)).toBe(agrees);
    expect(await answer(ADULT, o)).toBe(agrees ? 'admitted' : 'not_open');
  });

  it('with a list only the ids it names are admitted, exactly as spelled; an empty list names nobody', async () => {
    const rule = perDiemEligibility({ ...staging, enrolments: [NAMED] });
    expect(await rule.eligible(NAMED)).toBe(true);
    for (const id of [OTHER, NAMED.toUpperCase(), '']) {
      expect(await rule.eligible(id), id).toBe(false);
      expect(await rule.ownerEligible(id, owner(ADULT), NOW), id).toBe('not_open');
    }
    expect(await perDiemEligibility({ ...staging, enrolments: [] }).eligible(NAMED)).toBe(false);
  });

  it('a name on the list changes no other answer', async () => {
    const named = { ...staging, enrolments: [NAMED] };
    expect(await answer(ADULT, named, NOW, NAMED)).toBe('admitted');
    expect(await answer(undefined, named, NOW, NAMED)).toBe('date_of_birth_required');
    expect(await answer(HOLDER_16, named, NOW, NAMED)).toBe('guardian_consent_required');
    expect(await answer('2015-05-05', named, NOW, NAMED)).toBe('under_minimum_age');
  });

  it.each([
    { appEnv: 'prod', crowdedBinding: 'live' },
    { appEnv: 'prod', crowdedBinding: 'sandbox' },
    { appEnv: 'staging', crowdedBinding: 'live' },
    { appEnv: 'staging', crowdedBinding: undefined },
    { appEnv: undefined, crowdedBinding: 'sandbox' },
  ] as const)('a list admits nobody under $appEnv with $crowdedBinding', async (o) => {
    expect(await perDiemEligibility({ ...o, enrolments: [NAMED] }).eligible(NAMED)).toBe(false);
  });
});
