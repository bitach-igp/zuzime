// A closure refund that is paid by hand (T-2135, REQ-WAL-005, REQ-ADM-005): what its page and its route decide, apart from rendering.
// Finance proposes what happened at the bank and a different finance member approves or rejects the proposal shown (T-2134). An answer
// that did not arrive is said to be unknown, and the page it leads to sends the same key again. No account number is asked for or shown.
import { isUuidShape } from '@zuz/domain';
import { at, MARKETS, type Fact } from '../addons/view.ts';
import { SIGN_IN_REASON_TEXT } from '../auth/guard.ts';
import { ClosureRefundOutcomeUnknownError, type AdminActor, type AdminDataError, type ClosureRefundDecisionInput, type ClosureRefundDetail, type ClosureRefundOutcome, type ClosureRefundProposalInput, type ClosureRefundResolutionRow, type ClosureRefundState } from '../data/types.ts';
import { money$ } from '../institutions/view.ts';
import { OWN_APPROVAL_WORDS } from '../ui/own-approval.ts';

export const refundHref = (id: string): string => `/closure-refunds/${encodeURIComponent(id)}`;
export const actionsHref = (id: string): string => `${refundHref(id)}/actions`;
export const REASON_MAX = 500;

export const OUTCOME_WORDS: Record<ClosureRefundOutcome, string> = { paid: 'Paid at the bank', not_paid: 'Not paid' };
const STATE_WORDS: Record<ClosureRefundState, string> = {
  created: 'Not sent',
  submitted: 'Under way at the funding provider',
  pending: 'Under way',
  pending_hold: 'Held',
  settled: 'Paid',
  failed: 'Not paid: ended',
  reversed: 'Reversed',
  cancelled: 'Cancelled, never sent',
};

export type ClosureRefundAction = 'propose' | 'approve' | 'reject';
const ACTIONS: readonly ClosureRefundAction[] = ['propose', 'approve', 'reject'];
/** The form to send again after no answer: the same key, and for a decision the same proposal. */
export interface Resend {
  action: ClosureRefundAction;
  key: string;
  proposalId?: string | undefined;
}

export interface RefundModel {
  facts: Fact[];
  proposal?: { id: string; facts: Fact[]; canApprove: boolean; canReject: boolean; waiting: string } | undefined;
  canPropose: boolean;
  /** Why no form is offered. */
  settling?: string | undefined;
  /** An approval with no answer of a refund that reads paid: sending it again finishes a closing step that did not run. */
  repeatApproval?: string | undefined;
}

const fact = (label: string, value: string | undefined, href?: string): Fact[] => (value ? [{ label, value, ...(href ? { href } : {}) }] : []);

/** A convenience for the screen: the API's role and two-person checks are the gate. */
export function refundModel(r: ClosureRefundDetail, actor: AdminActor, now: Date, resend?: Resend, ownApproval = false): RefundModel {
  const finance = actor.roles.includes('finance');
  const p = r.proposal;
  const own = p !== undefined && p.requestedBy.toLowerCase() === actor.subject.toLowerCase();
  const open = finance && p !== undefined && Date.parse(p.expiresAt) > now.getTime();
  const decides = open && !own;
  const waiting = !finance ? 'A second finance member decides this proposal.' : own ? (ownApproval ? OWN_APPROVAL_WORDS : 'You proposed this. A different finance member decides it.') : 'Check the payment on the bank’s own list and the refund at the funding provider, then approve or reject.';
  const settling = p ? undefined : !r.waitsByHand ? 'This refund does not wait to be paid by hand, so there is nothing to propose.' : !finance ? 'Finance settles this refund.' : undefined;
  const repeat = finance && !p && r.state === 'settled' && resend?.action === 'approve' ? resend.proposalId : undefined;
  return {
    facts: [
      ...fact('State', r.state === 'submitted' && r.waitsByHand ? 'Waits to be paid by hand' : STATE_WORDS[r.state]),
      ...fact('Set aside in the member’s purse', money$(r.amount)),
      ...fact('To pay to the member’s bank', money$(r.sourceAmount)),
      ...fact('Market', r.market),
      ...fact('Member', r.partyId, `/customers/${encodeURIComponent(r.partyId)}`),
      ...fact('Refund', r.id),
      ...fact('Load', r.loadTransferId),
      ...fact('Failure code', r.failureCode),
      ...fact('Refund made', at(r.createdAt)),
    ],
    ...(p
      ? {
          proposal: {
            id: p.id,
            facts: [...fact('Outcome', OUTCOME_WORDS[p.outcome]), ...fact('Bank payment reference', p.reference), ...fact('Paid on', p.paidOn), ...fact('Proposed by', p.requestedBy), ...fact('Expires', at(p.expiresAt))],
            canApprove: open && (!own || ownApproval) && r.waitsByHand,
            canReject: decides,
            waiting,
          },
        }
      : {}),
    canPropose: finance && r.waitsByHand && !p,
    ...(settling ? { settling } : {}),
    ...(repeat ? { repeatApproval: repeat } : {}),
  };
}

// The route.
export type ActionForm =
  | { action: 'propose'; input: ClosureRefundProposalInput }
  | { action: 'approve'; input: ClosureRefundDecisionInput & { proposalId: string } }
  | { action: 'reject'; input: ClosureRefundDecisionInput & { proposalId: string; reason: string } };

/** The posted form, or undefined when the page did not make it. What the values must look like is the API's to say. */
export function parseForm(refundId: string, field: (name: string) => string): ActionForm | undefined {
  const market = MARKETS.find((m) => m === field('market'));
  const key = field('key');
  if (!market || key.length < 8 || key.length > 128) return undefined;
  const base = { refundId, market, key };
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

/** The address of a lost answer: the code, the form's key and the proposal, and nothing that was typed. */
export const unknownQuery = (form: ActionForm): string =>
  new URLSearchParams({ error: `${form.action}_unknown`, key: form.input.key, ...(form.action === 'propose' ? {} : { proposalId: form.input.proposalId }) }).toString();

export function resendOf(query: Record<string, string | string[] | undefined>): Resend | undefined {
  const { error, key, proposalId } = query;
  const action = ACTIONS.find((a) => error === `${a}_unknown`);
  if (!action || typeof key !== 'string' || !isUuidShape(key)) return undefined;
  return { action, key, ...(typeof proposalId === 'string' && isUuidShape(proposalId) ? { proposalId } : {}) };
}

export function doneCode(action: ClosureRefundAction, r: ClosureRefundResolutionRow): string {
  if (action === 'reject') return 'rejected';
  if (action === 'propose') return r.status === 'pending' || r.status === 'awaiting_second_approval' ? 'proposed' : 'proposed_before';
  if (r.status !== 'approved') return 'approval_kept';
  return r.refundState === 'settled' || r.refundState === 'failed' ? `approved_${r.refundState}` : 'approved';
}

const word = (words: Record<string, string>, code: string | undefined): string | undefined => (code !== undefined && Object.hasOwn(words, code) ? words[code] : undefined);

const DONE_WORDS: Record<string, string> = {
  proposed: 'Proposed. Nothing moves until a different finance member approves it.',
  proposed_before: 'This form had already proposed, and that proposal has since been decided. Nothing new is waiting.',
  approved: 'Approved. Read the refund below for where it stands.',
  approved_settled: 'Approved: the refund is recorded as paid. The member’s account closes if nothing else holds it open.',
  approved_failed: 'Approved: the amount is back in the member’s Zuz wallet, and the refund ended as not paid.',
  approval_kept: 'Your approval was recorded, and the proposal still waits for another one. Nothing moved.',
  rejected: 'Rejected. Nothing moved, and a new proposal can be made.',
};
export const doneWords = (code: string | undefined): string | undefined => word(DONE_WORDS, code);

const ERROR_WORDS: Record<string, string> = {
  propose_unknown: 'No answer came back, so we do not know whether the proposal was recorded. Reload before doing anything else: a recorded proposal shows here. If none does, send the form below again.',
  approve_unknown: 'No answer came back, so we do not know whether the approval was recorded or the refund ended. Reload before doing anything else, and pay nothing again.',
  reject_unknown: 'No answer came back, so we do not know whether the proposal was rejected. Reload before doing anything else.',
  STEP_UP_REQUIRED: 'Confirm with your passkey, then submit the form again.',
  SESSION_ENDED: SIGN_IN_REASON_TEXT.expired,
  FORM: 'The form was incomplete, so nothing was sent. Fill in the form below.',
  FORBIDDEN: 'Only Zuz finance settles a refund paid by hand. Nothing changed.',
  OWN: 'A different finance member decides this proposal. Nothing changed.',
  SAME_APPROVER: 'You already decided this proposal. Nothing changed.',
  NOT_FOUND: 'That refund or proposal is not there. Nothing changed.',
  open: 'A proposal for this refund is already open, so this one was not recorded. It is approved or rejected first.',
  payable: 'The funding provider has this refund and may still pay it, so nothing changed here. Check it at the provider before anything is paid (RUN-17).',
  not_waiting: 'This refund does not wait to be paid by hand, so nothing changed.',
  moved: 'This refund has moved on since the page was read, so nothing changed.',
  key_used: 'This form had already proposed something else, so nothing changed. Fill in the form below.',
  decided: 'This proposal was already decided or its time is over, so your decision changed nothing. Read the refund below.',
  rate: 'Too many requests, so nothing was done. Wait a minute before trying again.',
  reference_account: 'The reference reads as an account or card number, so nothing was recorded. Enter the bank’s payment reference.',
  reference_shape: 'The reference is 1 to 64 letters, digits, spaces, dots, hyphens and slashes. Nothing was recorded.',
  paid_on_range: 'The day paid is from the day of the refund to today. Nothing was recorded.',
  paid_on_format: 'Enter the day it was paid. Nothing was recorded.',
  reason_account: 'The reason reads as holding an account or card number, so nothing was rejected.',
  reason_length: `Say why, in at most ${REASON_MAX} characters. Nothing was rejected.`,
  INVALID: 'The API refused what was typed, so nothing changed.',
  CONFLICT: 'The API refused this. Read the refund below: it shows whether anything changed.',
};
export const errorWords = (code: string | undefined): string | undefined => (code === undefined ? undefined : (word(ERROR_WORDS, code) ?? ERROR_WORDS['CONFLICT']));

/** A failed write as the closed code the page puts in words. */
export function refusalCode(action: ClosureRefundAction, e: AdminDataError): string {
  if (e instanceof ClosureRefundOutcomeUnknownError) return `${action}_unknown`;
  if (e.code === 'FORBIDDEN') return e.field === 'own' ? 'OWN' : e.field === 'session' ? 'SESSION_ENDED' : 'FORBIDDEN';
  if (e.code === 'SAME_APPROVER' || e.code === 'NOT_FOUND') return e.code;
  if (e.field && Object.hasOwn(ERROR_WORDS, e.field)) return e.field;
  // An approval ends the refund and then closes the account: a refusal of another kind may follow what was already written.
  return e.code === 'INVALID' && action !== 'approve' ? 'INVALID' : 'CONFLICT';
}
