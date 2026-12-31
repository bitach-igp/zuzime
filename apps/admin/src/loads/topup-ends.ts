// A per-diem load whose top-up the bank did not settle, ended by hand (T-2392, REQ-WAL-016, REQ-ADM-005): what its page and its route decide,
// apart from rendering. Finance proposes what it read at the bank and a different finance member approves or rejects the proposal shown
// (T-2381, T-2382). What an approval records is said before the button, and that it sends no money. A refusal is put in words; an answer that
// did not arrive is said to be unknown.
import { isUuidShape, type Money } from '@zuz/domain';
import { at, MARKETS, type Fact } from '../addons/view.ts';
import { SIGN_IN_REASON_TEXT } from '../auth/guard.ts';
import { TopUpEndOutcomeUnknownError, type AdminActor, type AdminDataError, type LoadState, type TopUpEndDecisionInput, type TopUpEndLoad, type TopUpEndOutcome, type TopUpEndProposalInput, type TopUpEndRow } from '../data/types.ts';
import { money$ } from '../institutions/view.ts';
import { OWN_APPROVAL_WORDS } from '../ui/own-approval.ts';

export const TOPUP_ENDS_HREF = '/loads/topup-ends';
export const ACTIONS_HREF = `${TOPUP_ENDS_HREF}/actions`;
export const REASON_MAX = 500;

const READERS = ['admin', 'finance', 'ops'];
/** A convenience for the menu: the API's role check is the gate. */
export const seesTopUpEnds = (roles: readonly string[]): boolean => READERS.some((r) => roles.includes(r));

export const OUTCOMES: readonly TopUpEndOutcome[] = ['topup_paid', 'paid_by_hand', 'payer_repaid'];
export const OUTCOME_WORDS: Record<TopUpEndOutcome, string> = { topup_paid: 'The bank shows the top-up', paid_by_hand: 'Paid to the per-diem by hand', payer_repaid: 'The payer has the money back' };
/** What finance has to have read at the bank before it proposes `outcome`. */
export const CONDITION_WORDS: Record<TopUpEndOutcome, string> = {
  topup_paid: 'Only if the bank shows the payment with the memo above.',
  paid_by_hand: 'Only if the bank shows no payment with that memo, made or pending, and one that finance made by hand to the same per-diem.',
  payer_repaid: 'Only if the bank shows no payment with that memo, made or pending, and the payer has the money back.',
};
const STATE_WORDS: Record<LoadState, string> = {
  created: 'Not sent',
  submitted: 'Sent to the bank, no answer yet',
  pending: 'Pending',
  pending_hold: 'On hold',
  settled: 'Settled',
  failed: 'Failed',
  reversed: 'Reversed',
  cancelled: 'Cancelled',
};

/** What an approval of `outcome` records, said before the button. */
export function recordWords(outcome: TopUpEndOutcome, amount: Money): string {
  const load = `the load of ${money$(amount)}`;
  const said =
    outcome === 'topup_paid'
      ? `${load} is recorded as settled, and its attempt with it.`
      : outcome === 'paid_by_hand'
        ? `${load} is recorded as settled, and an attempt that has not ended as failed, so Zuz does not send it.`
        : `${load} is recorded as failed, and an attempt that has not ended as failed. An open returned-payment case of the load is resolved.`;
  return `On approval, ${said} An open top-up case of the load is resolved; a dismissed one stays dismissed. This sends no money and posts nothing in the books.`;
}

export type TopUpEndAction = 'propose' | 'approve' | 'reject';
const ACTIONS: readonly TopUpEndAction[] = ['propose', 'approve', 'reject'];

export interface TopUpEndModel {
  facts: Fact[];
  /** Why no form is shown for this load, when it is not the reader's role. */
  closed?: string | undefined;
  proposal?: { id: string; outcome: TopUpEndOutcome; facts: Fact[]; canApprove: boolean; canReject: boolean; waiting: string } | undefined;
  /** The outcomes this person is offered a form for. */
  offered: TopUpEndOutcome[];
  /** Why an outcome has no form. */
  withheld: string[];
}

const fact = (label: string, value: string | undefined): Fact[] => (value ? [{ label, value }] : []);

/** Why nothing can be proposed or decided for this load now; undefined when it can. */
function closedWords(l: TopUpEndLoad, now: Date): string | undefined {
  if (l.onlyBankCanEnd) return 'Only the bank can end this load: a payment reference or a refusal of the bank is stored, and Zuz reads it to its end from that. Nothing is proposed or approved here.';
  if (!l.endableFrom) return 'It cannot be ended yet, and no time is stored to count from. Ask engineering.';
  return Date.parse(l.endableFrom) > now.getTime() ? `It can be ended from ${at(l.endableFrom)}: a bank call may still be under way. Reload the page then.` : undefined;
}

/** A convenience for the screen: the API's rules, role and two-person checks are the gate. `blocked`: an outcome of this load is unknown, so nothing is offered. */
export function topUpEndModel(l: TopUpEndLoad, actor: AdminActor, now: Date, blocked = false, ownApproval = false): TopUpEndModel {
  const finance = actor.roles.includes('finance');
  const closed = closedWords(l, now);
  const writes = finance && !blocked && !closed;
  const p = l.proposal;
  const own = p !== undefined && p.requestedBy.toLowerCase() === actor.subject.toLowerCase();
  const open = writes && p !== undefined && Date.parse(p.expiresAt) > now.getTime();
  // The API takes no approval of a payment by hand once the load's payment came back: it is rejected, and another outcome proposed.
  const overtaken = p?.outcome === 'paid_by_hand' && l.returned;
  const waiting = !finance ? 'A second finance member decides this proposal.' : closed ? 'Nothing is decided on this load here now.' : blocked ? 'Nothing more is offered for this load here: reload first.' : overtaken ? 'The payment of this load came back after this was proposed, so it cannot be approved. A finance member other than the proposer rejects it, and another outcome is proposed.' : own ? (ownApproval ? OWN_APPROVAL_WORDS : 'You proposed this. A different finance member decides it.') : 'Read the bank for the memo above, then approve or reject. Rejecting changes nothing on the load.';
  const mayPropose = writes && !p;
  const sent = l.attempt?.state === 'submitted';
  return {
    facts: [
      ...fact('Amount of the load', money$(l.amount)),
      ...fact('Top-up to the per-diem', l.topUp ? money$(l.topUp) : undefined),
      ...fact('Attempt', l.attempt ? `Attempt ${l.attempt.number}: ${l.attempt.state ? STATE_WORDS[l.attempt.state] : 'no payment made'}` : undefined),
      ...fact('Memo to look for at the bank', l.attempt?.memo),
      ...fact('Payment of the load', l.returned ? `Came back${l.returnCode ? ` (${l.returnCode})` : ''}` : 'Has not come back'),
      ...fact('Load made', at(l.createdAt)),
      ...fact('Load', l.id),
      ...fact('Market', l.market),
    ],
    ...(closed ? { closed } : {}),
    ...(p
      ? {
          proposal: {
            id: p.id,
            outcome: p.outcome,
            facts: [...fact('Outcome', OUTCOME_WORDS[p.outcome]), ...fact('Reference', p.reference), ...fact('Day', p.paidOn), ...fact('On attempt', p.attempt?.toString()), ...fact('Proposed by', p.requestedBy), ...fact('Expires', at(p.expiresAt))],
            canApprove: open && !overtaken && (!own || ownApproval),
            canReject: open && !own,
            waiting,
          },
        }
      : {}),
    offered: mayPropose ? OUTCOMES.filter((o) => (o === 'topup_paid' ? sent : o === 'paid_by_hand' ? !l.returned : true)) : [],
    withheld: mayPropose ? [...(sent ? [] : ['Top-up at the bank is not offered: no attempt of this load was sent to the bank and waits for its answer.']), ...(l.returned ? ['Paid by hand is not offered: the payment of this load came back.'] : [])] : [],
  };
}

// The route.
export type ActionForm =
  | { action: 'propose'; input: TopUpEndProposalInput }
  | { action: 'approve'; input: TopUpEndDecisionInput & { proposalId: string } }
  | { action: 'reject'; input: TopUpEndDecisionInput & { proposalId: string; reason: string } };

/** The posted form, or undefined when the page did not make it. What the values must look like is the API's to say. */
export function parseForm(field: (name: string) => string): ActionForm | undefined {
  const market = MARKETS.find((m) => m === field('market'));
  const loadId = field('loadId');
  const key = field('key');
  if (!market || !isUuidShape(loadId) || key.length < 8 || key.length > 128) return undefined;
  const base = { loadId, market, key };
  const action = field('action');
  if (action === 'propose') {
    const outcome = OUTCOMES.find((o) => o === field('outcome'));
    const reference = field('reference');
    const paidOn = field('paidOn');
    if (!outcome) return undefined;
    if (outcome !== 'payer_repaid') return { action, input: { ...base, outcome, reference, paidOn } };
    return { action, input: { ...base, outcome, ...(reference ? { reference } : {}), ...(paidOn ? { paidOn } : {}) } };
  }
  const proposalId = field('proposalId');
  if (!isUuidShape(proposalId)) return undefined;
  if (action === 'approve') return { action, input: { ...base, proposalId } };
  return action === 'reject' ? { action, input: { ...base, proposalId, reason: field('reason') } } : undefined;
}

/** The address of an unknown outcome: the code and the load, and nothing that was typed. */
export const unknownQuery = (form: ActionForm): string => new URLSearchParams({ error: `${form.action}_unknown`, load: form.input.loadId }).toString();

/** The loads the page offers nothing for after an unknown outcome: the one named, or all of them when none is. */
export function blockedBy(query: Record<string, string | string[] | undefined>): (loadId: string) => boolean {
  const { error, load } = query;
  if (!ACTIONS.some((a) => error === `${a}_unknown`)) return () => false;
  return typeof load === 'string' && isUuidShape(load) ? (id) => id === load : () => true;
}

export function doneCode(action: TopUpEndAction, r: TopUpEndRow): string {
  if (action === 'reject') return 'rejected';
  if (action === 'propose') return r.status === 'pending' || r.status === 'awaiting_second_approval' ? 'proposed' : 'proposed_before';
  if (r.status !== 'approved') return 'approval_kept';
  return r.loadState === 'settled' || r.loadState === 'failed' ? `approved_${r.loadState}` : 'approved';
}

const word = (words: Record<string, string>, code: string | undefined): string | undefined => (code !== undefined && Object.hasOwn(words, code) ? words[code] : undefined);

const DONE_WORDS: Record<string, string> = {
  proposed: 'Proposed. Nothing changes on the load until a different finance member approves it.',
  proposed_before: 'This form had already proposed, and that proposal has since been decided. Nothing new is waiting.',
  approved: 'Approved. Read the list below for where the load stands.',
  approved_settled: 'Approved: the load is recorded as settled. No money was sent.',
  approved_failed: 'Approved: the load is recorded as failed. No money was sent.',
  approval_kept: 'Your approval was recorded, and the proposal still waits for another one. The load is unchanged.',
  rejected: 'Rejected. The load is unchanged, and a new proposal can be made.',
};
export const doneWords = (code: string | undefined): string | undefined => word(DONE_WORDS, code);

const ERROR_WORDS: Record<string, string> = {
  propose_unknown: 'No answer came back, so we do not know whether the proposal was recorded. Nothing more is offered for that load here: reload first. A recorded proposal shows on the load.',
  approve_unknown: 'No answer came back, so we do not know whether the approval was recorded or the load ended. Do not approve again from here: reload first. A load that has ended is no longer in the list, but a reload shows only each market’s first page: check “More per-diem loads” too before reading it as ended.',
  reject_unknown: 'No answer came back, so we do not know whether the proposal was rejected. Nothing more is offered for that load here: reload first.',
  STEP_UP_REQUIRED: 'Confirm with your passkey, then submit the form again.',
  SESSION_ENDED: SIGN_IN_REASON_TEXT.expired,
  FORM: 'The form was incomplete, so nothing was sent. Reload the page, then fill in the form again.',
  FORBIDDEN: 'Only Zuz finance ends a per-diem load. Nothing changed.',
  OWN: 'A different finance member decides this proposal. Nothing changed.',
  SAME_APPROVER: 'You already decided this proposal. Nothing changed.',
  NOT_FOUND: 'That load or proposal is not there. Nothing changed. Reload the page.',
  proposal_open: 'A proposal for this load is already open, so this one was not recorded. Reload the page: it is approved or rejected first.',
  key_used: 'This form had already proposed something else, so nothing changed. Reload the page, then fill in the form again.',
  not_per_diem: 'This load is not on the per-diem rail, so nothing changed.',
  not_pending: 'This load is no longer waiting for its top-up, so nothing changed. Reload the page.',
  bank_call_may_start: 'A bank call for this top-up can still start, so nothing changed. Dismiss its case first.',
  too_soon: 'A bank call may still be under way, so nothing changed. Try again in a few minutes.',
  key_conflict: 'The key of this attempt names another transfer, so nothing changed. Ask engineering.',
  attempt_ended: 'The top-up has its outcome and the load goes on by itself, so nothing changed. Reload the page.',
  bank_answered: 'The bank answered this top-up, so the load is read to its end from that answer. Nothing changed.',
  no_submitted_attempt: 'No attempt of this load was sent to the bank and waits for its answer, so nothing changed.',
  payment_returned: 'The payment of this load came back, so it is not recorded as paid by hand. Nothing changed.',
  changed: 'The top-up changed since you read it, so nothing was recorded. Reload the page and read the bank again.',
  decided: 'This proposal was already decided or its time is over, so your decision changed nothing. Reload the page.',
  rate: 'Too many requests, so nothing was done. Wait a minute before trying again.',
  reference_account: 'The reference reads as an account or card number, so nothing was recorded. Enter the bank’s payment reference.',
  reference_shape: 'The reference is 1 to 64 letters, digits, spaces, dots, hyphens and slashes. Nothing was recorded.',
  paid_on_range: 'The day is from the day of the load to today. Nothing was recorded.',
  paid_on_format: 'Enter the day it was paid. Nothing was recorded.',
  repayment: 'Enter the reference and the day, which say how and when the payer was repaid. Nothing was recorded.',
  reason_account: 'The reason reads as holding an account or card number, so nothing was rejected.',
  reason_length: `Say why, in at most ${REASON_MAX} characters. Nothing was rejected.`,
  INVALID: 'The API refused what was typed, so nothing changed.',
  CONFLICT: 'The API refused this, so nothing changed. Reload the page to see where the load stands.',
};
export const errorWords = (code: string | undefined): string | undefined => (code === undefined ? undefined : (word(ERROR_WORDS, code) ?? ERROR_WORDS['CONFLICT']));

/** A failed write as the closed code the page puts in words. */
export function refusalCode(action: TopUpEndAction, e: AdminDataError): string {
  if (e instanceof TopUpEndOutcomeUnknownError) return `${action}_unknown`;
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
