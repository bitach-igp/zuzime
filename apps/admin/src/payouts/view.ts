// A payout held as unconfirmed, ended by hand (T-2165, REQ-PO-002, REQ-ADM-002, REQ-ADM-005): what its page and its route decide, apart from
// rendering. Finance proposes what the bank answered and a different finance member approves or rejects the proposal shown (T-2163, T-2164).
// What an approval posts is said before the button. A refusal is put in words; an answer that did not arrive is said to be unknown.
import { isUuidShape, type Money } from '@zuz/domain';
import { at, MARKETS, type Fact } from '../addons/view.ts';
import { SIGN_IN_REASON_TEXT } from '../auth/guard.ts';
import { PayoutEndOutcomeUnknownError, type AdminActor, type AdminDataError, type HeldPayout, type HeldPayoutState, type PayoutEndDecisionInput, type PayoutEndOutcome, type PayoutEndProposalInput, type PayoutEndRow } from '../data/types.ts';
import { money$ } from '../institutions/view.ts';
import { OWN_APPROVAL_WORDS } from '../ui/own-approval.ts';

export const HELD_HREF = '/payouts/held';
export const ACTIONS_HREF = `${HELD_HREF}/actions`;
export const REASON_MAX = 500;

const READERS = ['admin', 'finance', 'ops'];
/** A convenience for the menu: the API's role check is the gate. */
export const seesHeldPayouts = (roles: readonly string[]): boolean => READERS.some((r) => roles.includes(r));

export const OUTCOME_WORDS: Record<PayoutEndOutcome, string> = { paid: 'Paid at the bank', not_paid: 'Not paid' };
const STATE_WORDS: Record<HeldPayoutState, string> = {
  cooling_off: 'Cooling off',
  awaiting_second_approval: 'Waiting for its second approval',
  submitted: 'Sent to the bank',
  processing: 'Under way at the bank',
  settled: 'Paid',
  failed: 'Failed',
  reversed: 'Reversed',
  rejected: 'Rejected',
  cancelled: 'Cancelled',
};

/** When `not_paid` may be proposed or approved (RUN-01, "The hand-made end"). */
export const NOT_PAID_RULE = 'Not paid is proposed and approved only when the bank states in writing that it has not paid and will not pay this payout, naming its key or reference and its amount. “No such payout”, “pending” or no answer is not enough: the money stays set aside and the case stays open.';

/** What an approval of `outcome` posts, said before the button. */
export const postingWords = (outcome: PayoutEndOutcome, amount: Money): string =>
  outcome === 'paid'
    ? `On approval, the payout journal of ${money$(amount)} is posted if it is not there yet, and the payout is marked paid. Its cases are resolved. Zuz sends nothing to the bank.`
    : `On approval, ${money$(amount)} goes back to the account it came from (what was posted is reversed) and the payout reads failed. Its cases are resolved, and a member who paid is told once. Zuz sends nothing to the bank.`;

export type PayoutEndAction = 'propose' | 'approve' | 'reject';
const ACTIONS: readonly PayoutEndAction[] = ['propose', 'approve', 'reject'];

export interface HeldModel {
  facts: Fact[];
  proposal?: { id: string; outcome: PayoutEndOutcome; facts: Fact[]; canApprove: boolean; canReject: boolean; waiting: string } | undefined;
  canPropose: boolean;
}

const fact = (label: string, value: string | undefined): Fact[] => (value ? [{ label, value }] : []);

/** A convenience for the screen: the API's role and two-person checks are the gate. `blocked`: an outcome of this payout is unknown, so nothing is offered. */
export function heldModel(h: HeldPayout, actor: AdminActor, now: Date, blocked = false, ownApproval = false): HeldModel {
  const finance = actor.roles.includes('finance');
  const p = h.proposal;
  const own = p !== undefined && p.requestedBy.toLowerCase() === actor.subject.toLowerCase();
  const open = !blocked && finance && p !== undefined && Date.parse(p.expiresAt) > now.getTime();
  const decides = open && !own;
  const waiting = !finance ? 'A second finance member decides this proposal.' : own ? (ownApproval ? OWN_APPROVAL_WORDS : 'You proposed this. A different finance member decides it.') : 'Check the status above, the bank reference and the bank’s written answer, then approve or reject. Rejecting posts nothing.';
  return {
    facts: [
      ...fact('Amount', money$(h.amount)),
      ...fact('Payer', h.payerKind === 'institution' ? 'Institution' : 'Member'),
      ...fact('Account ends in', h.ibanLast4),
      ...fact('Status now', STATE_WORDS[h.state]),
      ...fact('Ask the bank in its case by the key', h.payoutKey),
      ...fact('Bank reference', h.bankReference ?? 'None recorded'),
      ...fact('Payout made', at(h.createdAt)),
      ...fact('Held since', at(h.heldAt)),
      ...fact('Payout', h.id),
      ...fact('Market', h.market),
    ],
    ...(p
      ? {
          proposal: {
            id: p.id,
            outcome: p.outcome,
            facts: [...fact('Outcome', OUTCOME_WORDS[p.outcome]), ...fact('Bank payment reference', p.reference), ...fact('Paid on', p.paidOn), ...fact('Proposed by', p.requestedBy), ...fact('Expires', at(p.expiresAt))],
            canApprove: open && (!own || ownApproval),
            canReject: decides,
            waiting,
          },
        }
      : {}),
    canPropose: !blocked && finance && !p,
  };
}

// The route.
export type ActionForm =
  | { action: 'propose'; input: PayoutEndProposalInput }
  | { action: 'approve'; input: PayoutEndDecisionInput & { proposalId: string } }
  | { action: 'reject'; input: PayoutEndDecisionInput & { proposalId: string; reason: string } };

/** The posted form, or undefined when the page did not make it. What the values must look like is the API's to say. */
export function parseForm(field: (name: string) => string): ActionForm | undefined {
  const market = MARKETS.find((m) => m === field('market'));
  const payoutId = field('payoutId');
  const key = field('key');
  if (!market || !isUuidShape(payoutId) || key.length < 8 || key.length > 128) return undefined;
  const base = { payoutId, market, key };
  const action = field('action');
  if (action === 'propose') {
    const outcome = field('outcome');
    if (outcome === 'not_paid') return { action, input: { ...base, outcome } };
    return outcome === 'paid' ? { action, input: { ...base, outcome, reference: field('reference'), paidOn: field('paidOn') } } : undefined;
  }
  const proposalId = field('proposalId');
  if (!isUuidShape(proposalId)) return undefined;
  if (action === 'approve') return { action, input: { ...base, proposalId } };
  return action === 'reject' ? { action, input: { ...base, proposalId, reason: field('reason') } } : undefined;
}

/** The address of an unknown outcome: the code and the payout, and nothing that was typed. */
export const unknownQuery = (form: ActionForm): string => new URLSearchParams({ error: `${form.action}_unknown`, payout: form.input.payoutId }).toString();

/** The payouts the page offers nothing for after an unknown outcome: the one named, or all of them when none is. */
export function blockedBy(query: Record<string, string | string[] | undefined>): (payoutId: string) => boolean {
  const { error, payout } = query;
  if (!ACTIONS.some((a) => error === `${a}_unknown`)) return () => false;
  return typeof payout === 'string' && isUuidShape(payout) ? (id) => id === payout : () => true;
}

export function doneCode(action: PayoutEndAction, r: PayoutEndRow): string {
  if (action === 'reject') return 'rejected';
  if (action === 'propose') return r.status === 'pending' || r.status === 'awaiting_second_approval' ? 'proposed' : 'proposed_before';
  if (r.status !== 'approved') return 'approval_kept';
  return r.payoutState === 'settled' || r.payoutState === 'failed' ? `approved_${r.payoutState}` : 'approved';
}

const word = (words: Record<string, string>, code: string | undefined): string | undefined => (code !== undefined && Object.hasOwn(words, code) ? words[code] : undefined);

const DONE_WORDS: Record<string, string> = {
  proposed: 'Proposed. Nothing is posted until a different finance member approves it.',
  proposed_before: 'This form had already proposed, and that proposal has since been decided. Nothing new is waiting.',
  approved: 'Approved. Read the list below for where the payout stands.',
  approved_settled: 'Approved: the payout is recorded as paid, and its cases are resolved.',
  approved_failed: 'Approved: the money is back in the account it came from, the payout reads failed, and its cases are resolved.',
  approval_kept: 'Your approval was recorded, and the proposal still waits for another one. Nothing was posted.',
  rejected: 'Rejected. Nothing was posted, the payout stays held, and a new proposal can be made.',
};
export const doneWords = (code: string | undefined): string | undefined => word(DONE_WORDS, code);

const ERROR_WORDS: Record<string, string> = {
  propose_unknown: 'No answer came back, so we do not know whether the proposal was recorded. Nothing more is offered for that payout here: reload first. A recorded proposal shows on the payout.',
  approve_unknown: 'No answer came back, so we do not know whether the approval was recorded or the payout ended. Do not approve again from here: reload first. A payout that has ended is no longer in the list, but a reload shows only each market’s first page: check “More held payouts” too before reading it as ended.',
  reject_unknown: 'No answer came back, so we do not know whether the proposal was rejected. Nothing more is offered for that payout here: reload first.',
  STEP_UP_REQUIRED: 'Confirm with your passkey, then submit the form again.',
  SESSION_ENDED: SIGN_IN_REASON_TEXT.expired,
  FORM: 'The form was incomplete, so nothing was sent. Reload the page, then fill in the form again.',
  FORBIDDEN: 'Only Zuz finance ends a held payout. Nothing changed.',
  OWN: 'A different finance member decides this proposal. Nothing changed.',
  SAME_APPROVER: 'You already decided this proposal. Nothing changed.',
  NOT_FOUND: 'That payout or proposal is not there. Nothing changed. Reload the page.',
  open: 'A proposal for this payout is already open, so this one was not recorded. Reload the page: it is approved or rejected first.',
  key_used: 'This form had already proposed something else, so nothing changed. Reload the page, then fill in the form again.',
  not_waiting: 'This payout is no longer waiting for its outcome, so nothing changed. Reload the page.',
  not_held: 'This payout is not held as unconfirmed, so nothing changed. Reload the page.',
  going_back: 'The money of this payout is going back already, so nothing changed. Reload the page.',
  closed: 'The account that paid is closed, so this was not recorded and nothing was posted. Keep the case open and follow RUN-01.',
  not_returnable: 'This payout has ended or cannot be returned, so nothing was posted. Keep the case open and follow RUN-01.',
  decided: 'This proposal was already decided or its time is over, so your decision changed nothing. Reload the page.',
  rate: 'Too many requests, so nothing was done. Wait a minute before trying again.',
  reference_account: 'The reference reads as an account or card number, so nothing was recorded. Enter the bank’s payment reference.',
  reference_shape: 'The reference is 1 to 64 letters, digits, spaces, dots, hyphens and slashes. Nothing was recorded.',
  paid_on_range: 'The day paid is from the day of the payout to today. Nothing was recorded.',
  paid_on_format: 'Enter the day it was paid. Nothing was recorded.',
  reason_account: 'The reason reads as holding an account or card number, so nothing was rejected.',
  reason_length: `Say why, in at most ${REASON_MAX} characters. Nothing was rejected.`,
  INVALID: 'The API refused what was typed, so nothing changed.',
  CONFLICT: 'The API refused this, so nothing was posted. Reload the page to see where the payout stands.',
};
export const errorWords = (code: string | undefined): string | undefined => (code === undefined ? undefined : (word(ERROR_WORDS, code) ?? ERROR_WORDS['CONFLICT']));

/** A failed write as the closed code the page puts in words. */
export function refusalCode(action: PayoutEndAction, e: AdminDataError): string {
  if (e instanceof PayoutEndOutcomeUnknownError) return `${action}_unknown`;
  if (e.code === 'FORBIDDEN') return e.field === 'own' ? 'OWN' : e.field === 'session' ? 'SESSION_ENDED' : 'FORBIDDEN';
  if (e.code === 'SAME_APPROVER' || e.code === 'NOT_FOUND') return e.code;
  if (e.field && Object.hasOwn(ERROR_WORDS, e.field)) return e.field;
  return e.code === 'INVALID' ? 'INVALID' : 'CONFLICT';
}

/** The status of a refusal answered in place: below 500, so the page's prompt shows its words. */
export function refusalStatus(e: AdminDataError): number {
  if (e.field === 'rate') return 429;
  if (e.code === 'FORBIDDEN') return 403;
  if (e.code === 'NOT_FOUND') return 404;
  return e.code === 'INVALID' ? 422 : 409;
}
