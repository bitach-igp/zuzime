// An institution's payout accounts in the console (T-1798, REQ-INS-012): what the screen decides, apart from rendering. One
// compliance member records an account and a different one approves it. The full number goes to the API in the request body
// only; a problem or a refusal travels back to the page as a code.
import type { AdminActor, PayoutAccountInput, PayoutAccountRow } from '../data/types.ts';
import { isCompliance } from './kyb.ts';

export const canRecord = (actor: AdminActor): boolean => isCompliance(actor);
/** The second approval is compliance, on a pending account, and its recorder's only where one person may (`own`, `ui/own-approval.ts`). */
export const canApprove = (a: PayoutAccountRow, actor: AdminActor, own = false): boolean => isCompliance(actor) && a.status === 'pending' && (own || a.recordedBy !== actor.subject);

export type PayoutProblem = 'iban' | 'iban_long' | 'holder' | 'holder_long' | 'evidence' | 'evidence_long';

/** The record form, checked before the call. The API holds the rules on the number and the holder's name. */
export function parsePayoutForm(f: { iban?: string | undefined; holderName?: string | undefined; evidenceRef?: string | undefined; key?: string | undefined }): { ok: true; input: PayoutAccountInput } | { ok: false; problems: PayoutProblem[] } {
  const problems: PayoutProblem[] = [];
  const iban = (f.iban ?? '').replace(/[\s-]+/g, '').toUpperCase();
  const holderName = (f.holderName ?? '').replace(/\s+/g, ' ').trim();
  const evidenceRef = (f.evidenceRef ?? '').trim();
  if (!iban) problems.push('iban');
  else if (iban.length > 40) problems.push('iban_long');
  if (!holderName) problems.push('holder');
  else if (holderName.length > 70) problems.push('holder_long');
  if (!evidenceRef) problems.push('evidence');
  else if (evidenceRef.length > 500) problems.push('evidence_long');
  return problems.length ? { ok: false, problems } : { ok: true, input: { iban, holderName, evidenceRef, key: f.key ?? '' } };
}

const PROBLEM_WORDS: Record<PayoutProblem, string> = {
  iban: 'Enter the IBAN from the bank’s ownership letter.',
  iban_long: 'The IBAN is at most 40 characters.',
  holder: 'Enter the holder name as the bank’s ownership letter states it.',
  holder_long: 'The holder name is at most 70 characters.',
  evidence: 'Say where the ownership letter is kept.',
  evidence_long: 'The evidence reference is at most 500 characters.',
};
export const payoutProblemWords = (p: PayoutProblem): string => PROBLEM_WORDS[p];
export const payoutProblem = (v: string): PayoutProblem | undefined => (Object.hasOwn(PROBLEM_WORDS, v) ? (v as PayoutProblem) : undefined);

const DONE_WORDS: Record<string, string> = {
  recorded: 'Recorded. A different compliance member approves it; payouts stop until then.',
  approved: 'Approved. The list below shows the account payouts go to.',
};
export const payoutDoneWords = (code: string | undefined): string | undefined => (code && Object.hasOwn(DONE_WORDS, code) ? DONE_WORDS[code] : undefined);

const ERROR_WORDS: Record<string, string> = {
  HOLDER_REFUSED: 'The holder name was not accepted: it must match the registered name the KYB identifier check found. Nothing was recorded.',
  NO_REGISTERED_NAME: 'There is no registered name yet: run the KYB identifier check first. Nothing was recorded.',
  IBAN_REFUSED: 'The IBAN was not accepted: check that it is a complete Israeli IBAN. Nothing was recorded.',
  INVALID: 'The account was not recorded: check the fields.',
  RECORD_CONFLICT: 'This form already recorded a different account. Look at the list below, then reload the page.',
  RECORD_UNKNOWN: 'No answer came back, so we do not know whether the account was recorded. Look at the accounts below before trying again.',
  APPROVE_UNKNOWN: 'No answer came back, so we do not know whether the account was approved. Look at the accounts below before trying again.',
  APPROVE_NOT_SENT: 'The accounts could not be read, so the approval was not sent. Look at the accounts below before trying again.',
  REPLACED: 'That account was replaced by a newer one, so your approval was not sent. Look at the accounts below.',
  REPLACED_SINCE: 'A newer account was recorded while you approved, so the one you approved is not where payouts go. Look at the accounts below.',
  SAME_APPROVER: 'You recorded this account, so a different compliance member has to approve it.',
  FORBIDDEN: 'Only Zuz compliance records and approves payout accounts.',
  NOT_FOUND: 'That institution or account was not found.',
  STEP_UP_REQUIRED: 'Confirm with your passkey, then submit the form again.',
};
/** A refusal carried back on the redirect, in words. */
export function payoutErrorWords(code: string | undefined): string | undefined {
  if (code === undefined) return undefined;
  return Object.hasOwn(ERROR_WORDS, code) ? ERROR_WORDS[code] : 'Something went wrong. Look at the accounts below before trying again.';
}
