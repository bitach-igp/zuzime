// The per-diem eligibility rule for test enrolments (T-1902, REQ-WAL-002): outside production, a per-diem can be opened for enrolments named
// in configuration (`PERDIEM_TEST_ENROLMENTS`). With none named there is no rule and `MemberAccountService` keeps its default refusal.
// The config already refuses the key in production and with a live bank binding; the rule checks both again, and answers no unless the
// environment and the binding are stated. A named enrolment also needs an owner whose date of birth on file shows 18 or over: that is what
// the member typed (T-0738), a guard against naming a minor by mistake, not proof of age.
import type { APP_ENVS } from '@zuz/domain';
import type { MemberAccountServiceDeps } from './member-accounts.ts';

export interface PerDiemTestRuleOptions {
  enrolments?: readonly string[] | undefined;
  appEnv?: (typeof APP_ENVS)[number] | undefined;
  crowdedBinding?: 'sandbox' | 'live' | undefined;
}

export type PerDiemTestRule = Required<Pick<MemberAccountServiceDeps, 'eligible' | 'ownerEligible'>>;

/** 18 or over on the UTC date of `now`; false for a missing or unreadable date. `YYYY-MM-DD` strings compare as dates. */
export function isAdultOn(dateOfBirth: string | undefined, now: Date): boolean {
  if (dateOfBirth === undefined || !/^\d{4}-\d{2}-\d{2}$/.test(dateOfBirth)) return false;
  const latest = `${now.getUTCFullYear() - 18}${now.toISOString().slice(4, 10)}`;
  return dateOfBirth <= latest;
}

export function perDiemTestRule(o: PerDiemTestRuleOptions): PerDiemTestRule | undefined {
  if (!o.enrolments?.length) return undefined;
  const named = new Set(o.enrolments);
  const allowed = o.appEnv !== undefined && o.appEnv !== 'prod' && o.crowdedBinding === 'sandbox';
  return {
    eligible: async (enrolmentId) => allowed && named.has(enrolmentId),
    ownerEligible: (owner, now) => allowed && isAdultOn(owner.dateOfBirth, now),
  };
}
