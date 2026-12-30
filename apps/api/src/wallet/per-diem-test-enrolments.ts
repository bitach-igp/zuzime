// The join page's age check (REQ-INS-031). The rule of a per-diem open, its test enrolments included, is per-diem-eligibility.ts (T-2290).
import { ADULT_AGE, isAtLeast } from './per-diem-eligibility.ts';

/** 18 or over on the UTC date of `now`; false for a missing or unreadable date. */
export const isAdultOn = (dateOfBirth: string | undefined, now: Date): boolean => isAtLeast(dateOfBirth, ADULT_AGE, now);
