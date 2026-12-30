// Who a per-diem is opened for (T-2290, REQ-WAL-002, REQ-INS-031). The institution's finance staff or admin approves an open by pressing it,
// with a step-up (member-account-handlers.ts); the institution's own bank account and its KYB are checked first (`perDiemHome`). This rule
// then admits a holder of 18 or older, and one of 14 to 17 whose guardian's consent is recorded for the enrolment.
// It admits nobody unless the environment is stated and agrees with the bank binding: `prod` with `live`, any other with `sandbox`.
// `PERDIEM_TEST_ENROLMENTS` (T-1902; refused by the config in production and with a live binding) narrows it to the enrolments it names.
// The date is the one on file at the open, however it got there. Nothing here logs, and an answer carries no date and no age.
import type { APP_ENVS } from '@zuz/domain';
import type { OpenMemberAccountInput } from '@zuz/ports';

export const MIN_HOLDER_AGE = 14;
export const ADULT_AGE = 18;
/** The earliest date of birth `parseFundingDetails` takes. */
const EARLIEST = '1900-01-01';

/** `not_open`: the environment, the binding or the named list admits no open of this enrolment. */
export type PerDiemAdmission = 'admitted' | 'not_open' | 'date_of_birth_required' | 'under_minimum_age' | 'guardian_consent_required';

export interface PerDiemEligibilityOptions {
  appEnv?: (typeof APP_ENVS)[number] | undefined;
  crowdedBinding?: 'sandbox' | 'live' | undefined;
  /** Given, only these enrolments are admitted, and none in production. */
  enrolments?: readonly string[] | undefined;
  /** Exactly `true` for a recorded consent that is live now. Anything else, an error included, is no consent. */
  guardianConsent?: ((enrolmentId: string) => Promise<boolean>) | undefined;
}

export interface PerDiemEligibility {
  /** What is known before the owner details are read. */
  eligible(enrolmentId: string): Promise<boolean>;
  ownerEligible(enrolmentId: string, owner: Pick<OpenMemberAccountInput['owner'], 'dateOfBirth'>, now: Date): Promise<PerDiemAdmission>;
}

/** A calendar date from 1900 to the UTC date of `now`, written `YYYY-MM-DD`. */
function isBirthDate(v: string | undefined, now: Date): v is string {
  if (v === undefined || !/^\d{4}-\d{2}-\d{2}$/.test(v) || v < EARLIEST || v > now.toISOString().slice(0, 10)) return false;
  const day = new Date(`${v}T00:00:00.000Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === v;
}

/** `years` or older on the UTC date of `now`; false for a missing, unreadable or future date. `YYYY-MM-DD` strings compare as dates. */
export function isAtLeast(dateOfBirth: string | undefined, years: number, now: Date): boolean {
  return isBirthDate(dateOfBirth, now) && dateOfBirth <= `${now.getUTCFullYear() - years}${now.toISOString().slice(4, 10)}`;
}

export function perDiemEligibility(o: PerDiemEligibilityOptions): PerDiemEligibility {
  const agrees = o.appEnv === 'prod' ? o.crowdedBinding === 'live' : o.appEnv !== undefined && o.crowdedBinding === 'sandbox';
  const named = o.enrolments && new Set(o.enrolments);
  const opens = (enrolmentId: string): boolean => agrees && (named === undefined || (o.appEnv !== 'prod' && named.has(enrolmentId)));
  const consented = async (enrolmentId: string): Promise<boolean> => {
    try {
      return (await o.guardianConsent?.(enrolmentId)) === true;
    } catch {
      return false;
    }
  };
  return {
    eligible: async (enrolmentId) => opens(enrolmentId),
    ownerEligible: async (enrolmentId, { dateOfBirth }, now) => {
      if (!opens(enrolmentId)) return 'not_open';
      if (!isBirthDate(dateOfBirth, now)) return 'date_of_birth_required';
      if (!isAtLeast(dateOfBirth, MIN_HOLDER_AGE, now)) return 'under_minimum_age';
      if (isAtLeast(dateOfBirth, ADULT_AGE, now)) return 'admitted';
      return (await consented(enrolmentId)) ? 'admitted' : 'guardian_consent_required';
    },
  };
}
