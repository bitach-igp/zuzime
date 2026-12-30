// Ledger corrections in the console (T-1810, REQ-LED-001, REQ-ADM-002): what the pages and their route decide, apart from rendering.
// Finance proposes the reversal of one journal and other finance people approve it; the last approval needed posts one new reversing
// journal. The API holds every rule and may refuse to post while the correction is approved: it then stays approved and not posted, and
// the same approval is sent again later. A refusal travels as a closed code; what was typed, and the API's own line, only in a body.
import { isUuidShape } from '@zuz/domain';
import { SIGN_IN_REASON_TEXT } from '../auth/guard.ts';
import { LedgerCorrectionOutcomeUnknownError, type AdminActor, type AdminDataError, type LedgerCorrectionInput, type LedgerCorrectionRow, type LedgerCorrectionStatus, type LedgerJournal } from '../data/types.ts';

export const REASON_MAX = 500;
export const CORRECTIONS_HREF = '/ledger/corrections';
export const CORRECTIONS_ACTION = `${CORRECTIONS_HREF}/actions`;

const isFinance = (actor: AdminActor): boolean => actor.roles.includes('finance');
/** Staff ids compare without regard to letter case. */
export const isProposer = (c: Pick<LedgerCorrectionRow, 'requestedBy'>, actor: AdminActor): boolean => c.requestedBy.toLowerCase() === actor.subject.toLowerCase();
export const isOpen = (c: Pick<LedgerCorrectionRow, 'status' | 'expiresAt'>, now: Date): boolean => (c.status === 'pending' || c.status === 'awaiting_second_approval') && Date.parse(c.expiresAt) > now.getTime();
/** Every approval needed is in, and there is no reversing journal. */
export const isUnposted = (c: LedgerCorrectionRow): boolean => c.status === 'approved' && !c.reversal;

export const canPropose = (j: Pick<LedgerJournal, 'reversedById'>, actor: AdminActor): boolean => isFinance(actor) && !j.reversedById;
/** `own`: one person may approve their own here (`ui/own-approval.ts`). */
export const canApprove = (c: LedgerCorrectionRow, actor: AdminActor, now: Date, own = false): boolean => isFinance(actor) && isOpen(c, now) && (own || !isProposer(c, actor));
/** The proposer may withdraw their own; an approved correction can no longer be turned down. */
export const canReject = (c: LedgerCorrectionRow, actor: AdminActor, now: Date): boolean => isFinance(actor) && isOpen(c, now);
/** Its approvals do not expire, so there is no time limit here. */
export const canPost = (c: LedgerCorrectionRow, actor: AdminActor, own = false): boolean => isFinance(actor) && isUnposted(c) && (own || !isProposer(c, actor));

export function stateWords(c: LedgerCorrectionRow, now: Date): { words: string; tone: string } {
  if (c.reversal) return { words: 'posted', tone: 'green' };
  if (c.status === 'approved') return { words: 'approved, not posted', tone: 'red' };
  if (c.status === 'rejected') return { words: 'turned down', tone: '' };
  return isOpen(c, now) ? { words: 'waiting', tone: 'amber' } : { words: 'expired', tone: '' };
}
export const approvalsWords = (c: LedgerCorrectionRow): string => `${c.approvals} of ${c.required}`;
/** What this person's approval does, as the list stood when it was read. */
export function neededWords(c: LedgerCorrectionRow, own = false): string {
  // The proposer's own approval, where one person may give it, is the only one needed.
  const after = own ? 0 : c.required - c.approvals - 1;
  if (after <= 0) return 'Your approval is the last one needed: it posts the reversing journal.';
  return after === 1 ? 'After yours, 1 more approval is needed.' : `After yours, ${after} more approvals are needed.`;
}

export const FILTERS: readonly { status?: LedgerCorrectionStatus; words: string }[] = [{ words: 'All' }, { status: 'awaiting_second_approval', words: 'Waiting' }, { status: 'approved', words: 'Approved' }, { status: 'rejected', words: 'Turned down' }, { status: 'expired', words: 'Expired' }];
export const statusFrom = (v: string | undefined): LedgerCorrectionStatus | undefined => FILTERS.find((f) => f.status !== undefined && f.status === v)?.status;
export function correctionsHref(status?: LedgerCorrectionStatus, cursor?: string): string {
  const query = [...(status ? [`status=${status}`] : []), ...(cursor ? [`cursor=${encodeURIComponent(cursor)}`] : [])];
  return query.length ? `${CORRECTIONS_HREF}?${query.join('&')}` : CORRECTIONS_HREF;
}

export type CorrectionProblem = 'journal' | 'reason' | 'reason_long';
const PROBLEM_WORDS: Record<CorrectionProblem, string> = { journal: 'Open the journal again: the form does not name one.', reason: 'Say why.', reason_long: `The reason is at most ${REASON_MAX} characters.` };
export const problemWords = (p: CorrectionProblem): string => PROBLEM_WORDS[p];

export function parseReason(v: string | undefined): { ok: true; reason: string } | { ok: false; problems: CorrectionProblem[] } {
  const reason = (v ?? '').trim();
  if (!reason) return { ok: false, problems: ['reason'] };
  return reason.length > REASON_MAX ? { ok: false, problems: ['reason_long'] } : { ok: true, reason };
}
export function parseProposal(f: { journalId?: string | undefined; reason?: string | undefined; key?: string | undefined }): { ok: true; input: LedgerCorrectionInput } | { ok: false; problems: CorrectionProblem[] } {
  const journalId = f.journalId ?? '';
  const parsed = parseReason(f.reason);
  const known = isUuidShape(journalId);
  if (!parsed.ok || !known) return { ok: false, problems: [...(known ? [] : (['journal'] as const)), ...(parsed.ok ? [] : parsed.problems)] };
  return { ok: true, input: { journalId, reason: parsed.reason, key: f.key ?? '' } };
}

const word = (words: Record<string, string>, code: string | undefined): string | undefined => (code !== undefined && Object.hasOwn(words, code) ? words[code] : undefined);

const DONE_WORDS: Record<string, string> = {
  proposed: 'Proposed. Nothing is posted until other finance people approve it.',
  proposed_before: 'This form had already proposed a correction, so no second one was made. It is in the list with the reason it was sent with then.',
  approved: 'Your approval is counted. Nothing is posted until every approval needed is in.',
  posted: 'Posted. The list links the new reversing journal.',
  rejected: 'Turned down. Nothing was posted.',
};
export const correctionDoneWords = (code: string | undefined): string | undefined => word(DONE_WORDS, code);

const ERROR_WORDS: Record<string, string> = {
  STEP_UP_REQUIRED: 'Confirm with your passkey, then submit the form again.',
  FORBIDDEN: 'Only Zuz finance proposes and decides ledger corrections.',
  SESSION_ENDED: SIGN_IN_REASON_TEXT.expired,
  RATE_LIMITED: 'Too many requests, so nothing was done. Wait a minute before trying again.',
  INVALID: 'Nothing was done: the request was refused as invalid. The reason may hold characters that are not plain text.',
  NOT_FOUND: 'That correction was not found, so nothing was done.',
  OWN: 'You proposed this correction, so other finance people approve it and post it.',
  SAME_APPROVER: 'You already approved this correction and each person decides once, so nothing changed. A different finance person decides next.',
  DECIDED: 'Nothing changed: this correction was already decided or its time is over. The list shows how it ended.',
  PROPOSE_NOT_FOUND: 'That journal was not found, so nothing was proposed.',
  PROPOSE_REVERSED: 'This journal is already reversed, so nothing was proposed. Reload the page to see the journal that reversed it.',
  PROPOSE_SETTLED: 'What this form proposed is already decided or its time is over, so nothing new is waiting. The list shows how it ended. A new proposal is made on the journal’s page.',
  PROPOSE_UNKNOWN: 'No answer came back, so we do not know whether the correction was proposed. Look at the list of corrections. Sending this same form again does not make a second proposal.',
  APPROVE_REVERSED: 'This journal is already reversed, so nothing was posted now. If the correction shows no reversing journal of its own, another one reversed the journal and this one will not post.',
  APPROVE_UNKNOWN: 'No answer came back, so we do not know whether the approval was counted or the reversing journal was posted. Look at the list before doing anything else.',
  APPROVE_UNCLEAR: 'The answer does not say that the reversing journal was posted. Look at the list before doing anything else.',
  REJECT_UNKNOWN: 'No answer came back, so we do not know whether the correction was turned down. Look at the list before doing anything else.',
  REJECT_UNCLEAR: 'The answer does not say that the correction was turned down. Look at the list before doing anything else.',
};
export const correctionErrorWords = (code: string | undefined): string | undefined => (code === undefined ? undefined : (word(ERROR_WORDS, code) ?? 'Something went wrong. Look at the list before trying again.'));

/** The list could not be read, in words. */
export const listErrorWords = (code: string): string =>
  code === 'FORBIDDEN' ? 'Only Zuz finance may read ledger corrections.' : code === 'INVALID' ? 'That page of the list is no longer there. Open the list again.' : 'The list of corrections could not be read, so none are shown. Try again shortly.';

export type CorrectionAction = 'propose' | 'approve' | 'reject';
/** A failed write as the status, the closed code and the words that answer it. `LEDGER` carries the API's own line. */
export function correctionRefusal(action: CorrectionAction, e: AdminDataError): { status: number; code: string; words: string } {
  const is = (status: number, code: string) => ({ status, code, words: correctionErrorWords(code)! });
  const verb = action.toUpperCase();
  if (e instanceof LedgerCorrectionOutcomeUnknownError) return is(503, `${verb}_UNKNOWN`);
  if (e.code === 'CONFLICT') {
    if (e.field === 'rate') return is(429, 'RATE_LIMITED');
    if (e.field === 'decided') return is(409, 'DECIDED');
    if (e.field === 'reversed') return is(409, `${verb}_REVERSED`);
    const words =
      action === 'approve'
        ? `No reversing journal was posted by this answer. The ledger’s answer: “${e.message}”. Look at the list of corrections: if it shows this one as approved, not posted, any finance person other than its proposer can try again there when the ledger allows it.`
        : `Nothing was done. The ledger’s answer: “${e.message}”.`;
    return { status: 409, code: 'LEDGER', words };
  }
  if (e.code === 'FORBIDDEN') return is(403, e.field === 'own' ? 'OWN' : e.field === 'session' ? 'SESSION_ENDED' : 'FORBIDDEN');
  if (e.code === 'NOT_FOUND') return is(404, action === 'propose' ? 'PROPOSE_NOT_FOUND' : 'NOT_FOUND');
  return is(e.code === 'UNAVAILABLE' ? 503 : 422, e.code);
}

const HTML_ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (text: string | undefined): string => (text ?? '').replace(/[&<>"']/g, (c) => HTML_ENTITIES[c]!);

export type CorrectionTyped = { action: 'propose'; journalId?: string | undefined; reason?: string | undefined; key?: string | undefined } | { action: 'reject'; id?: string | undefined; reason?: string | undefined } | { action: 'approve' };

/** The answer to a plain post that did not go through: the words, and for a typed form the same entries, in the body only. */
export function correctionRetryPage(typed: CorrectionTyped, words: string): string {
  const hidden = (name: string, v: string | undefined) => `<input type="hidden" name="${name}" value="${escapeHtml(v)}">`;
  let form = '';
  if (typed.action !== 'approve') {
    const names = typed.action === 'propose' ? hidden('journalId', typed.journalId) + hidden('key', typed.key) : hidden('id', typed.id);
    form = `<form method="post" action="${CORRECTIONS_ACTION}">${hidden('action', typed.action)}${names}<p><label>Reason<br><input name="reason" dir="auto" maxlength="${REASON_MAX}" required value="${escapeHtml(typed.reason)}"></label></p><p><button type="submit">${typed.action === 'propose' ? 'Propose a reversal' : 'Turn down'}</button></p></form>`;
  }
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Ledger corrections</title></head><body><main><h1>Ledger corrections</h1><p role="alert">${escapeHtml(words)}</p>${form}<p><a href="${CORRECTIONS_HREF}">Open the list of corrections</a></p></main></body></html>`;
}
