// An institution's credit limits in the console (T-1799, REQ-INS-008): what the screen decides, apart from rendering. One
// admin proposes a limit and a different admin approves it. A refusal travels back to the page as a code.
import { money } from '@zuz/domain';
import type { AdminActor, CreditProposalInput, CreditProposalRow } from '../data/types.ts';
import { majorToMinor } from './view.ts';

export const REASON_MAX = 500;
/** The largest limit the store holds (a signed 64-bit count of minor units). */
const MINOR_MAX = 9_223_372_036_854_775_807n;
/** Digits, grouped in threes by commas or not at all (a grouped amount does not start with zero), with up to two decimals. */
const AMOUNT = /^(\d+|[1-9]\d{0,2}(,\d{3})+)(\.\d{1,2})?$/;

export const isAdmin = (actor: AdminActor): boolean => actor.roles.includes('admin');

export const isOpen = (p: Pick<CreditProposalRow, 'status' | 'expiresAt'>, now: Date): boolean => p.status === 'awaiting_second_approval' && Date.parse(p.expiresAt) > now.getTime();

/** The second approval is an admin's, on an open proposal, and never its proposer's. */
export const canApprove = (p: CreditProposalRow, actor: AdminActor, now: Date): boolean => isAdmin(actor) && isOpen(p, now) && p.proposedBy !== actor.subject;

/** Major units as typed into minor units, zero allowed. Any other shape is refused: "1,50" and "0,500" are not read as grouped amounts. */
export function parseLimitAmount(text: string): bigint | undefined {
  const typed = text.trim();
  if (!AMOUNT.test(typed)) return undefined;
  const minor = /^[0.,]+$/.test(typed) ? 0n : majorToMinor(typed);
  return minor !== undefined && minor <= MINOR_MAX ? minor : undefined;
}

export type LimitProblem = 'currency' | 'amount' | 'reason' | 'reason_long';

export function parseLimitForm(f: { currency?: string | undefined; amount?: string | undefined; reason?: string | undefined; key?: string | undefined }): { ok: true; input: CreditProposalInput } | { ok: false; problems: LimitProblem[] } {
  const problems: LimitProblem[] = [];
  const currency = f.currency === 'ILS' || f.currency === 'USD' ? f.currency : undefined;
  if (!currency) problems.push('currency');
  const minor = parseLimitAmount(f.amount ?? '');
  if (minor === undefined) problems.push('amount');
  const reason = (f.reason ?? '').trim();
  if (!reason) problems.push('reason');
  else if (reason.length > REASON_MAX) problems.push('reason_long');
  if (problems.length || !currency || minor === undefined) return { ok: false, problems };
  return { ok: true, input: { limit: money(minor, currency), reason, key: f.key ?? '' } };
}

const PROBLEM_WORDS: Record<LimitProblem, string> = {
  currency: 'Choose shekels or dollars.',
  amount: 'Enter the limit as an amount of zero or more, like 20,000.00, with a point before the decimals.',
  reason: 'Say why.',
  reason_long: 'The reason is at most 500 characters.',
};
export const limitProblemWords = (p: LimitProblem): string => PROBLEM_WORDS[p];
export const limitProblem = (v: string): LimitProblem | undefined => (Object.hasOwn(PROBLEM_WORDS, v) ? (v as LimitProblem) : undefined);

const DONE_WORDS: Record<string, string> = {
  proposed: 'Proposed. A different admin approves it; the limit is unchanged until then.',
  approved: 'Approved. The list below shows the limit.',
};
export const creditDoneWords = (code: string | undefined): string | undefined => (code && Object.hasOwn(DONE_WORDS, code) ? DONE_WORDS[code] : undefined);

const ERROR_WORDS: Record<string, string> = {
  INVALID: 'The request was refused as invalid, so the limit is unchanged. Look at the limits and proposals below.',
  KYB_CLOSED: 'Credit is closed for this institution: its KYB is not fully approved, or a sanctions match is open. The limit is unchanged.',
  RATE_LIMITED: 'Too many requests. Wait a minute, then look at the limits and proposals below before trying again.',
  PROPOSE_CONFLICT: 'This form already proposed a different limit. Look at the proposals below, then reload the page.',
  PROPOSE_SETTLED: 'That proposal was already decided or has expired, so nothing new is waiting. Look at the limits below.',
  PROPOSE_UNKNOWN: 'No answer came back, so we do not know whether the limit was proposed. Look at the proposals below before trying again.',
  APPROVE_CONFLICT: 'The approval was refused: the proposal was already decided or has expired, or you already decided it. Look at the limits below.',
  APPROVE_UNKNOWN: 'No answer came back, so we do not know whether the limit was approved. Look at the limits below before trying again.',
  APPROVE_NOT_SENT: 'The proposals could not be read, so the approval was not sent. Look at the limits below before trying again.',
  NOT_OPEN: 'That proposal is no longer waiting, so your approval was not sent. Look at the limits below.',
  NOT_APPLIED: 'The answer does not say the limit was applied. Look at the limits below before doing anything else.',
  SAME_APPROVER: 'You proposed this limit, so a different admin has to approve it.',
  FORBIDDEN: 'Only Zuz admins propose and approve credit limits.',
  NOT_FOUND: 'That institution or proposal was not found.',
  STEP_UP_REQUIRED: 'Confirm with your passkey, then submit the form again.',
};
/** A refusal carried back on the redirect, in words. */
export function creditErrorWords(code: string | undefined): string | undefined {
  if (code === undefined) return undefined;
  return Object.hasOwn(ERROR_WORDS, code) ? ERROR_WORDS[code] : 'Something went wrong. Look at the limits and proposals below before trying again.';
}
