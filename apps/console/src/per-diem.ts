// I06's "Per-diem account" card (T-1806, REQ-WAL-002, REQ-INS-029): one button that asks the API (T-1290) to open the student's account at the
// bank, after a passkey step-up. Finance and admins see the card while wallet.perDiem is on; every answer is one line. An open that got no
// answer may have happened: its line says so, and the retry goes with the same Idempotency-Key.
import type { ApiError } from '@zuz/sdk';
import type { MyInstitution } from './api.ts';
import { canSend } from './funder-link.ts';
import { t, type Locale } from './i18n.ts';

export type PerDiemAnswer = { kind: 'opened' | 'already' | 'rejected' | 'details' | 'birthDate' | 'eligibility' | 'underAge' | 'consent' | 'gone' | 'retry' | 'unknown' | 'signed_out' | 'hidden' };

export const FLAG = 'wallet.perDiem';

/** The card shows for finance and admins (the roles that send a funder link) while the flag is on, for a student the API opens an account for. */
export const showCard = (role: MyInstitution['role'], features: Readonly<Record<string, boolean>>, status: string): boolean =>
  canSend(role) && features[FLAG] === true && (status === 'verified' || status === 'active');

/** What the API's 200 means for the card. */
export const answerOfOpened = (r: { status: 'open' | 'owner_rejected'; created: boolean }): PerDiemAnswer => ({
  kind: r.status === 'owner_rejected' ? 'rejected' : r.created ? 'opened' : 'already',
});

/** The reasons of the rule at the open (T-2290). */
const REFUSALS = new Map<unknown, 'underAge' | 'consent'>([
  ['under_minimum_age', 'underAge'],
  ['guardian_consent_required', 'consent'],
]);

/** What an API refusal means for the card; 404 and FEATURE_OFF hide it. A 5xx leaves the outcome unknown, whatever its body says. */
export function answerOfError(e: ApiError): PerDiemAnswer {
  if (e.status === 404 || e.code === 'FEATURE_OFF') return { kind: 'hidden' };
  if (e.status >= 500) return { kind: 'unknown' };
  if (e.code === 'UNAUTHENTICATED') return { kind: 'signed_out' };
  if (e.status === 403) return { kind: 'gone' };
  if (e.status === 422 && e.problem['detailsRequired'] === true) return { kind: e.problem['field'] === 'dateOfBirth' ? 'birthDate' : 'details' };
  if (e.status === 422 && e.problem['eligibilityRequired'] === true) return { kind: REFUSALS.get(e.problem['reason']) ?? 'eligibility' };
  return { kind: 'retry' };
}

/** The one line an answer reads as; nothing for a hidden card. */
export function lineOf(a: PerDiemAnswer, locale: Locale): { text: string; error: boolean } | undefined {
  if (a.kind === 'hidden') return undefined;
  return { text: t(a.kind === 'signed_out' ? 'error.signedOut' : `perDiem.${a.kind}`, locale), error: a.kind !== 'opened' && a.kind !== 'already' };
}

/** One press, one key: kept across a retry of the same press, new for the next. */
export interface Press {
  memberId: string;
  key: string;
}
export const pressFor = (last: Press | undefined, memberId: string, newKey: () => string): Press => (last && last.memberId === memberId ? last : { memberId, key: newKey() });

/** A press is settled once the API said what happened; an unknown outcome or a "try again" keeps its key. */
export const settled = (a: PerDiemAnswer): boolean => a.kind !== 'unknown' && a.kind !== 'retry' && a.kind !== 'signed_out';
