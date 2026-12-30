// An institution's credit limits in the console (T-1799, REQ-INS-008): what the screen decides, apart from rendering. One
// admin proposes a limit and a different admin approves it. A refusal travels back to the page as a code.
import { money, parseMajor } from '@zuz/domain';
import type { AdminActor, CreditProposalInput, CreditProposalRow } from '../data/types.ts';

export const REASON_MAX = 500;
export const isAdmin = (actor: AdminActor): boolean => actor.roles.includes('admin');

export const isOpen = (p: Pick<CreditProposalRow, 'status' | 'expiresAt'>, now: Date): boolean => p.status === 'awaiting_second_approval' && Date.parse(p.expiresAt) > now.getTime();

/** The second approval is an admin's, on an open proposal, and its proposer's only where one person may (`own`, `ui/own-approval.ts`). */
export const canApprove = (p: CreditProposalRow, actor: AdminActor, now: Date, own = false): boolean => isAdmin(actor) && isOpen(p, now) && (own || p.proposedBy !== actor.subject);

export type LimitProblem = 'currency' | 'amount' | 'reason' | 'reason_long';

export function parseLimitForm(f: { currency?: string | undefined; amount?: string | undefined; reason?: string | undefined; key?: string | undefined }): { ok: true; input: CreditProposalInput } | { ok: false; problems: LimitProblem[] } {
  const problems: LimitProblem[] = [];
  const currency = f.currency === 'ILS' || f.currency === 'USD' ? f.currency : undefined;
  if (!currency) problems.push('currency');
  // Zero is a limit too.
  const minor = parseMajor(f.amount ?? '', currency ?? 'ILS');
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
  PROPOSE_UNKNOWN: 'No answer came back, so we do not know whether the limit was proposed. Press Propose limit again without changing anything: the same press, with nothing changed, cannot make a second proposal. If you reload the page, look at the proposals before trying again.',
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

/** A refused proposal is answered on the form that made it (T-2212), so these words do not point at a list on the page. */
const PROPOSE_WORDS: Record<string, string> = {
  INVALID: 'The API refused the entry, so this press proposed nothing. Check the amount and the reason, then press Propose limit again.',
  RATE_LIMITED: 'Too many requests, so this press proposed nothing. Wait a minute, then press Propose limit again.',
};
const PROPOSE_STATUS: Record<string, number> = { INVALID: 422, KYB_CLOSED: 409, RATE_LIMITED: 429, FORBIDDEN: 403, NOT_FOUND: 404 };
export const proposeRefusal = (code: string): { status: number; words: string } => ({ status: PROPOSE_STATUS[code] ?? 503, words: PROPOSE_WORDS[code] ?? creditErrorWords(code)! });

const HTML_ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (c) => HTML_ENTITIES[c]!);

export interface LimitTyped {
  currency?: string | undefined;
  amount?: string | undefined;
  reason?: string | undefined;
  key?: string | undefined;
}

/**
 * The proposal form given back to a plain post that was refused: the same attempt key and what was typed, in the answer's body and
 * never in an address. `back` is the credit limits page's path.
 */
export function proposeRetryPage(back: string, typed: LimitTyped, words: string): string {
  const v = (s: string | undefined) => escapeHtml(s ?? '');
  const option = (c: 'ILS' | 'USD') => `<option value="${c}"${typed.currency === c ? ' selected' : ''}>${c}</option>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Propose a limit</title></head><body><main><h1>Propose a limit</h1><p role="alert">${escapeHtml(words)}</p><form method="post" action="${v(back)}/actions"><input type="hidden" name="action" value="propose"><input type="hidden" name="key" value="${v(typed.key)}"><p><label>Currency<br><select name="currency">${option('ILS')}${option('USD')}</select></label></p><p><label>Limit<br><input name="amount" required maxlength="26" inputmode="decimal" autocomplete="off" value="${v(typed.amount)}"></label></p><p><label>Reason<br><input name="reason" dir="auto" maxlength="${REASON_MAX}" required value="${v(typed.reason)}"></label></p><p><button type="submit">Propose limit</button></p></form><p><a href="${v(back)}">Back to credit limits</a></p></main></body></html>`;
}
