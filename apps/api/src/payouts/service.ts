// Payouts (T-0510, REQ-PO-001/002): ILS to a validated payee through the PayoutPort. Every payout is a
// transfer of kind 'payout' driven by the PayoutWorkflow, whose id is the member's Idempotency-Key. The
// rules sit in front of the money: a new payee over ₪2,000 cools off 24 hours (the transfer waits in
// pending_hold with the release time and nothing has moved); amounts over the two-person threshold wait
// for a finance approver (ops.approval_request, kind payout, subject the transfer id). Only then does
// the journal post, wallet → partner_settlement under `{key}:settle`, and the vendor pull carry the same
// key. A failed webhook reverses that journal once and tells the payer by push (SEQ-09).
//
// The journals of one payout take turns (T-1997): the reserve, the payout, the reversal of each, and every state they lead to is written under
// the lock of the payout's `ops.transfer` row, after reading there its state and the journals already posted (`PayoutJournals`). So a payout is
// sent only while it is live and its reserve, when it has one, stands; it is recorded settled only over a standing payout journal, and failed or
// cancelled only once nothing posted for it stands. A reversed journal means an ending began: a run that stopped there is finished by the next.
// Lock order: the advisory `wallet:{id}` lock of the account a journal debits (`postNoOverdraft`: the member's wallet, the institution's master, or
// the reserve), the payout's row, the balance rows in account-id order. A transfer, a card hold and an allowance payment take the same `wallet:{id}`
// lock first; a credit check takes no lock of an account. One guard takes the payer's `identity.user_account` row, that of a reversal (`end`,
// T-1925): the user row `for share` (an institution has none), then the payout's row, then the balance rows. The closure takes the user row
// `for update` before the balance rows, and nothing that holds a payout's row asks for the user row. No guard here asks the rail.
//
// A payout takes money only while it is there (T-2000): the reserve, and the journal of a payout that has none, read the balance under that lock, in
// the posting transaction. Short of it, nothing is posted, the rail is not asked and the payout fails with INSUFFICIENT_FUNDS, but only when, under
// its row's lock, it is live and has neither journal: an end recorded before stands, a payout already posted is answered with its journal, and
// one reserved meanwhile is sent from its reserve.
//
// A closed account takes no money back (T-1925): closure waits for a payout with no final state, and for an account closed all the same the
// ending posts nothing. The payout stays open, is marked held, and a case `account_closed` keeps it for staff; the sweep leaves it to them.
//
// A payout that stopped is finished by the worker (T-2005): `resumable` lists it and `resume` gives it its turn. The marker of a failure's notice and
// the case for a person are written under the payout's row, and take no lock after it that another holder of the row could be waiting with.
//
// A payout the bank has is also read by the worker until it ends (T-2020, `follow.ts`): a final answer goes through `answer`, the path of a message.
//
// A payout held as unconfirmed may also be ended by two finance members (T-2163, `admin/payout-end.ts`), in one transaction under the locks
// above, over the same journals and guards. That end stands as any other: a later answer of the bank posts nothing, and one that differs opens
// the payout's case again with both.
//
// An institution's payout keeps the person who asked for it, written with its transfer (T-2026); no later step takes another. A payout not yet sent
// (the rail was never asked for it: `asked`) goes only while the checks of its request hold, read again by the run that would send it: `blocked`.
// An institution's also goes only to the payout account verified then (T-2102): one asked for with no reference is repeated only to that account,
// and else is held for a person. The requester's own approval of it is written under the same check, and a payout refused there ends at once
// (T-2166).
//
// A failed payout carries one of our codes (`FailureCode`); the provider's own text goes to no answer, notice, event or log (T-2166).
//
// `runPayout` is the deterministic body over `PayoutActivities`, so the scheduler (ADR-002) runs it
// and tests drive it without a vendor; `PayoutService` is both the activities and the HTTP-facing entry.
import { DomainError, fromWire, money, toWire, type Money } from '@zuz/domain';
import { PayoutError, type PayeeValidation, type Payout as VendorPayout, type PayoutPort } from '@zuz/ports';
import { uuidv7 } from '@zuz/domain';
import type { ApprovalService } from '../approvals/service.ts';
import { approversRequired, SECOND_APPROVER_THRESHOLD_MINOR } from '../approvals/service.ts';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { Database, SqlClient } from '../db.ts';
import { openCase } from '../ops/cases.ts';
import { entityOf, linkRef, refOf } from '../ops/external-ref.ts';
import { getMarker, putMarker } from '../ops/workflow-marker.ts';
import { AccountService } from '../ledger/accounts.ts';
import type { IdentityRepository } from '../auth/repository.ts';
import type { StaffOf } from '../institutions/staff-role.ts';
import { PostgresLedger, type PostedJournal } from '../ledger/post.ts';
import { TransferService, type Transfer } from '../transfers/service.ts';
import { TERMINAL_STATES, type TransferState } from '../transfers/state-machine.ts';
import { settleKey } from '../transfers/journal-keys.ts';
import type { InboundEvent } from '../webhooks/store.ts';
import type { WebhookVerifier } from '../webhooks/verify.ts';
import { checkPayee, type PayeeCheck } from './iban.ts';
import type { KybGate } from '../institutions/kyb-gate.ts';
import type { PayoutAccounts } from '../institutions/payout-account.ts';
import type { NoticeGate } from '../notify/gate.ts';
import { noticeKey, noticeNotSent } from '../notify/tell.ts';
import { markRefundRead as markTried } from '../wallet/load-closed.ts';

export const PAYOUT_FLAG = 'payouts.nium';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** `ops.workflow_marker` kind linking a payout (the transfer) to its payee (T-0770; value = the payee id). Older payouts keep an `ops.external_ref` `payee` row (`{payeeId}:{transferId}`), still read as a fallback. */
const PAYEE_KIND = 'payout_payee';
/** `ops.workflow_marker` kind: who asked for an institution's payout (T-2026), written with its transfer; value `{role} {partyId}`. */
const REQUESTER_KIND = 'payout_requester';
export const PAYOUT_PROVIDER = 'payout';
export const PAYOUT_JOURNAL_KIND = 'payout';
export const COOL_OFF_MS = 24 * 60 * 60_000;
/** A first payout to a payee above this cools off (REQ-PO-002: ₪2,000). */
export const COOL_OFF_THRESHOLD_MINOR = 200_000n;
export const FAILED_TEMPLATE = 'money.payout_failed';
export const CHECKING_TEMPLATE = 'money.payout_checking';
/** A reason a notice may carry: short, letters and underscores, so the gate reads neither an address nor a price in it. */
const REASON_CODE = /^[A-Za-z_]{1,31}$/;
/** `ops.workflow_marker` kind: this payout (the transfer) is held for a person (T-1907). Written once; no run that finds it asks the rail. */
const HELD_KIND = 'payout_unconfirmed';
/** The marker's value: the payer is to be told, under `TOLD_KIND` (T-2007). An older hold has the value `held`: its payer was told before it was written. */
const NOTICE_DUE = 'notice_due';
/** `ops.workflow_marker` kind: a run took the notice of this payout's hold (T-2007). Written once, just before the push, which is asked for by that run only. */
const TOLD_KIND = 'payout_checking_notice';
/** `ops.workflow_marker` kind: the payer of this failed payout is to be told (T-2005). Written once, value `NOTICE_DUE`, by the transaction that records `failed`. */
const FAILED_KIND = 'payout_failed_notice';
/** `ops.workflow_marker` kind: a run took the notice of this payout's failure (T-2005). Written once, just before the push, or with no push when a request's own answer tells the payer. */
const FAILED_TOLD_KIND = 'payout_failed_told';
export const HELD_CASE = 'payout_outcome_unknown';
/** The approval kind of a hand-made end (T-2163); the request's payload names the transfer and the outcome. */
export const PAYOUT_END_KIND = 'payout_end';
/** The failure code of a held payout that finance found unpaid at the bank (T-2163). */
export const NOT_PAID_CODE = 'PAYOUT_NOT_PAID';
/**
 * Why a payout is put in front of a person: no answer from the rail for 30 minutes; refused on a later attempt; asked of a provider that is not the bound
 * one; an unanswered attempt too old to repeat; or a payout that keeps failing with an error (`stopped`, T-2005). Or one the bank has that reading does
 * not end (T-2020): still not final after days, a reference the provider does not know, or an answer about another payout or amount. Or one not sent
 * that waits for a check of its request with its money set aside (`not_allowed`, T-2026). Or an institution's with its journal and no reference, whose
 * account, read right before the call, is no longer the verified one (`account_changed`, T-2102). Or one that would end unpaid while its payer's
 * account is closed (`account_closed`, T-1925).
 */
export type HeldReason = 'no_answer' | 'refused_later' | 'other_provider' | 'too_old_to_ask' | 'stopped' | 'not_final' | 'unknown_reference' | 'answer_differs' | 'not_allowed' | 'account_changed' | 'account_closed';
/** A check of a payout's request that does not hold now (T-2026). */
export type SendBlock = 'recovery_hold' | 'not_finance_staff' | 'kyb_closed' | 'account_changed';
/** Why the requester's own approval was not written: the check that did not hold (T-2166). A refused payout is never sent. */
export class RequestRefused extends DomainError {
  readonly blocked: SendBlock;
  constructor(blocked: SendBlock) {
    const [code, detail] = REFUSALS[blocked];
    super(code, detail);
    this.blocked = blocked;
  }
}
const REFUSALS: Record<SendBlock, [DomainError['code'], string]> = {
  recovery_hold: ['RECOVERY_HOLD', 'The requester\'s account was recently recovered'],
  not_finance_staff: ['FORBIDDEN', 'The requester is not finance staff of this institution'],
  kyb_closed: ['FEATURE_OFF', 'Payouts are not open for this institution'],
  account_changed: ['IDEMPOTENCY_CONFLICT', 'The institution\'s payout account is no longer the one of this payout'],
};
/** Every code a failed payout carries (T-2166). */
export type FailureCode =
  | 'ACCOUNT_CLOSED' | 'INVALID_PAYEE' | 'PROVIDER_UNAVAILABLE' | 'PROVIDER_REFUSED'
  | 'INSUFFICIENT_FUNDS' | 'PAYOUT_FAILED' | typeof REJECTED | typeof APPROVAL_EXPIRED | typeof NOT_PAID_CODE;
/** The provider's reasons that are codes of ours; any other, an empty one and none are `PROVIDER_REFUSED`. */
const RAIL_REASONS = ['ACCOUNT_CLOSED', 'INVALID_PAYEE', 'PROVIDER_UNAVAILABLE'] as const;
const railFailure = (said: string | undefined): FailureCode => RAIL_REASONS.find((r) => r === said) ?? 'PROVIDER_REFUSED';
/** The port's payee problems: nothing else the provider says of a payee is passed on. */
const PAYEE_PROBLEMS: readonly string[] = ['IBAN_CHECKSUM', 'NOT_ISRAELI', 'NAME_MISMATCH', 'BANK_UNKNOWN'] satisfies PayeeValidation['reasons'];
const payeeProblems = (said: readonly string[]): string[] => said.filter((p) => PAYEE_PROBLEMS.includes(p));
/** A payout that waits for one of them this long after its money was set aside goes to a person. */
export const NOT_ALLOWED_AFTER_MS = 24 * 60 * 60_000;
/** An error's code as a case may carry it: letters and underscores, or a five-character SQLSTATE; never the error's text. */
const ERROR_CODE = /^([A-Z_]{1,31}|[0-9A-Z]{5})$/;
/**
 * `ops.workflow_marker` kind: one row for each call of the rail, taken before it (T-1907; value = the provider asked and when). Seqs are taken in
 * order, so a refusal of the first attempt takes the next one (value `REFUSED`) and no later attempt can start.
 */
const ATTEMPT_KIND = 'payout_attempt';
const REFUSED = 'refused';
export const UNMATCHED_CASE = 'payout_webhook_unmatched';
/** Only older rows have this kind (T-1907): nothing opens it, and the ops queue still lists and decides them (T-1766). */
export const STRANDED_CASE = 'payout_stranded';
export type PayoutState = 'cooling_off' | 'awaiting_second_approval' | 'submitted' | 'processing' | 'settled' | 'failed' | 'reversed' | 'rejected' | 'cancelled';
/** A second finance member rejected the payout: the transfer fails with this code before anything moved. */
export const REJECTED = 'REJECTED';
/**
 * A payout sent to the rail with no reference recorded is retried by the sweep from RETRY_AFTER_MS. When an attempt still fails
 * STRANDED_AFTER_MS after the first, it is held for a person (T-0541, T-1907, RUN-01): the rail may have it, so nothing reverses it by itself.
 */
export const RETRY_AFTER_MS = 5 * 60_000;
export const STRANDED_AFTER_MS = 30 * 60_000;
/** How long after the payout journal `createPayout` may be repeated under its key (T-2005); half of the time the port promises to know the key. */
export const ASK_AGAIN_WITHIN_MS = 12 * 60 * 60_000;
/** How long the worker takes up a member's payout that stopped before any money was set aside (T-2005). An older one ends unpaid. */
export const GOES_ON_WITHIN_MS = 24 * 60 * 60_000;
/** A payout that still fails with an error this long after its last step goes to a person (T-2005). */
export const STOPPED_AFTER_MS = 24 * 60 * 60_000;
/** A payout whose second approval was never given within its time (T-0540): failed, and its reserve released. */
export const APPROVAL_EXPIRED = 'APPROVAL_EXPIRED';

/** Whose money it is (T-0527): a member's own purse, or an institution's account, asked for by its finance staff. */
export type PayoutSource = { kind: 'member' } | { kind: 'institution'; requestedBy: string; requesterRole: 'finance' | 'org_admin' };

export interface PayoutInput {
  /** The member, or the institution, whose money pays out; the transfer's from party. */
  partyId: string;
  source: PayoutSource;
  payeeId: string;
  payee: { iban: string; name: string };
  amount: Money;
  reference: string;
}

/** The OpenAPI `Payout`. */
export interface PayoutView {
  id: string;
  state: PayoutState;
  amount: ReturnType<typeof toWire>;
  scheduledFor?: string;
  /** Present and true while the payout is held for a person because the rail's answer is not known (T-1907). */
  beingChecked?: true;
}

/** One institution payout as the list shows it; names come from the handler, which knows the staff. */
export interface InstitutionPayoutRow {
  view: PayoutView;
  transfer: Transfer;
  payee: { name: string; ibanLast4: string };
  requestedBy: string | undefined;
  approvers: string[];
  required: number;
  requestedByViewer: boolean;
}

/** The OpenAPI `MemberPayout` (T-1774): a member's own payout as they read it; the payee by name and last four digits only. */
export interface MemberPayoutView extends PayoutView {
  payee: { name: string; ibanLast4: string };
  reference: string;
  createdAt: string;
  failureCode?: string;
  cancellable?: true;
}

export interface PayoutActivities {
  begin(input: PayoutInput, workflowId: string, now: Date): Promise<Transfer>;
  /** True when the payee is new to this member and the amount is over the cooling-off threshold. */
  needsCoolOff(input: PayoutInput): Promise<boolean>;
  /** Parks the transfer for 24 hours. */
  coolOff(transfer: Transfer, now: Date): Promise<Transfer>;
  /**
   * A member's payout that waits has its amount reserved (wallet → pending), so it cannot be spent meanwhile; idempotent.
   * When the money is no longer there (spent before the reserve, on a run that resumes) the payout is failed and returned.
   */
  reserve(transfer: Transfer, input: PayoutInput, now: Date): Promise<Transfer | undefined>;
  /** False for an institution's payout with no requester recorded: it does not go on. */
  hasRequester(transfer: Transfer): Promise<boolean>;
  /** The check of the request that keeps a payout not yet sent from being sent now; undefined when every one holds. */
  blocked(transfer: Transfer, now: Date): Promise<SendBlock | undefined>;
  /** The 24 hours passed: the transfer leaves the hold and goes on to the approval and the rail. Undefined when another run has just released it, and goes on with it. */
  release(transfer: Transfer, now: Date): Promise<Transfer | undefined>;
  /** Approved, or no second approver needed. Opens the request on the first ask. Undefined when another run has just written the asker's approval and goes on, or has ended the payout. */
  approved(transfer: Transfer, input: PayoutInput, now: Date): Promise<boolean | undefined>;
  /** A payout whose approval was rejected or ran out: failed, the reserve released, the approval marked expired. Undefined when it is not due. */
  expireIfDue(transfer: Transfer, now: Date): Promise<Transfer | undefined>;
  /** True when the vendor has a payout for this transfer (its webhook finishes it). */
  atRail(transfer: Transfer): Promise<boolean>;
  /** Records a payout the rail has as sent, with its journal. */
  recordSent(transfer: Transfer, now: Date): Promise<Transfer>;
  /** Ends a payout whose money has gone back (its payout journal or its reserve), or whose only attempt was refused; it is never sent. Undefined when neither. */
  finishReturned(transfer: Transfer, now: Date): Promise<Transfer | undefined>;
  /** True when the payout is held for a person: the rail is not asked again. */
  isHeld(transfer: Transfer): Promise<boolean>;
  /** The payout's transfer as it stands now. */
  current(transfer: Transfer): Promise<Transfer | undefined>;
  /** A final status the rail sent for this payout before its reference was recorded. */
  keptOutcome(transfer: Transfer, payoutId: string): Promise<{ status: 'settled' | 'failed'; failureReason?: string } | undefined>;
  /** The journal (from the reserve, or the wallet when nothing was reserved → partner_settlement) and the vendor pull, both keyed by the workflow id. `answersRequest`: the payer reads a refusal in the answer to their request, so it sends no notice. */
  submit(transfer: Transfer, input: PayoutInput, workflowId: string, now: Date, answersRequest?: boolean): Promise<{ transfer: Transfer; payout?: VendorPayout; blocked?: SendBlock }>;
  /** The rail's final answer: settles or fails the payout, and answers it as it ended. An answer that disagrees with that end opens a case. */
  answer(transfer: Transfer, a: RailAnswer, now: Date): Promise<Transfer>;
}

/** A final status from the rail, in its answer to the call (no event) or in a message. */
export interface RailAnswer {
  payoutId: string;
  status: 'settled' | 'failed';
  failureReason?: string;
  eventId?: string;
}

/** What a case for a person says of a rail message or answer. */
interface StaffNote {
  eventId?: string;
  payout?: { payoutId: string; status: string; amount: { minor: string; currency: string } };
  transferId?: string;
  amount?: { minor: string; currency: string };
  code?: string;
}

export type RailSaid = 'answered' | 'unavailable';
/** What the rail said to the run that threw this error; undefined when the error is not the rail's. */
export const railSaid = (e: unknown): RailSaid | undefined => (e as { rail?: RailSaid } | undefined)?.rail;

export interface PayoutRun {
  workflowId: string;
  transfer: Transfer;
  /** Why the run stopped short of the vendor, when it did. */
  waiting?: 'cooling_off' | 'approval' | 'review' | 'switched_off' | 'rail_down' | 'not_allowed';
  /** With `not_allowed`: the check that did not hold. Absent when the payout has no requester recorded. */
  blocked?: SendBlock;
  /** What the rail said to this run; absent when it was not asked. A run that throws has it on its error (`railSaid`). */
  rail?: RailSaid;
  replayed: boolean;
}

/**
 * The workflow body. created → (cooling off: pending_hold → pending) → (approval) → submitted (journal
 * posted, vendor asked) → settled | failed by webhook. Every step is safe to repeat; a rerun resumes.
 */
export async function runPayout(a: PayoutActivities, input: PayoutInput, workflowId: string, now: Date, answersRequest = false): Promise<PayoutRun> {
  let t = await a.begin(input, workflowId, now);
  const replayed = t.state !== 'created';
  if (TERMINAL_STATES.has(t.state)) return { workflowId, transfer: t, replayed };
  const returned = await a.finishReturned(t, now);
  if (returned) return { workflowId, transfer: returned, replayed };
  if (!(await a.hasRequester(t))) return { workflowId, transfer: t, waiting: 'not_allowed', replayed };
  // At the rail already, whatever the state says: it is recorded as sent and its webhook finishes it. Otherwise (a `submitted` payout with no
  // vendor ref) the rail was down, or its answer was lost: it is asked again under the same key below (the journal is posted once, the vendor
  // makes one payout).
  if (await a.atRail(t)) return { workflowId, transfer: await a.recordSent(t, now), replayed };
  if (await a.isHeld(t)) return { workflowId, transfer: t, waiting: 'review', replayed };
  // Past the hold and already at the rail: the webhook finishes it.
  if (t.state === 'pending' && t.journalId) return { workflowId, transfer: t, replayed };
  if (t.state === 'pending_hold') {
    if (!t.holdReleasesAt || Date.parse(t.holdReleasesAt) > now.getTime()) {
      // Still cooling off: a payout whose run died between the hold and the reserve is reserved now rather than at the end of the cool-off.
      const gone = await a.reserve(t, input, now);
      return gone ? { workflowId, transfer: gone, replayed } : { workflowId, transfer: t, waiting: 'cooling_off', replayed };
    }
    // The cool-off is over. A payout waiting before it was reserved (a crash between the hold and the reserve, or one older than the
    // reserve) is reserved now, or failed if the money has gone.
    const gone = await a.reserve(t, input, now);
    if (gone) return { workflowId, transfer: gone, replayed };
    // A member's is left cooling off while a check does not hold, so they can still cancel it. An institution's goes on to its approver.
    const held = input.source.kind === 'member' ? await a.blocked(t, now) : undefined;
    if (held) return { workflowId, transfer: t, waiting: 'not_allowed', blocked: held, replayed };
    const released = await a.release(t, now);
    if (!released || TERMINAL_STATES.has(released.state)) return { workflowId, transfer: released ?? (await a.current(t)) ?? t, replayed };
    t = released;
  } else if ((t.state === 'created' || (t.state === 'submitted' && !t.journalId)) && (await a.needsCoolOff(input))) {
    // `submitted` with no journal: a run stopped (or still is) between the two steps of the cool-off.
    const held = await a.coolOff(t, now);
    if (held.state !== 'pending_hold') return { workflowId, transfer: held, replayed };
    const gone = await a.reserve(held, input, now);
    // Read again: it may have been cancelled, or ended, before the reserve.
    const after = gone ?? (await a.current(held)) ?? held;
    return { workflowId, transfer: after, ...(after.state === 'pending_hold' ? { waiting: 'cooling_off' as const } : {}), replayed };
  }
  // A rejected or lapsed approval ends the wait first (and returns the reserve); only then does a waiting payout hold funds.
  const ended = await a.expireIfDue(t, now);
  if (ended) return { workflowId, transfer: ended, replayed };
  const approved = await a.approved(t, input, now);
  if (approved === undefined) return { workflowId, transfer: (await a.current(t)) ?? t, replayed };
  if (!approved) {
    const gone = await a.reserve(t, input, now);
    return gone ? { workflowId, transfer: gone, replayed } : { workflowId, transfer: t, waiting: 'approval', replayed };
  }
  let r;
  try {
    r = await a.submit(t, input, workflowId, now, answersRequest);
  } catch (e) {
    // `submit` holds a payout whose rail call has had no usable answer for long enough; it is never reversed here (T-1907).
    const rail = railSaid(e);
    if (await a.isHeld(t).catch(() => false)) return { workflowId, transfer: (await a.current(t)) ?? t, waiting: 'review', ...(rail ? { rail } : {}), replayed };
    throw e;
  }
  t = r.transfer;
  if (r.blocked) return { workflowId, transfer: t, waiting: 'not_allowed', blocked: r.blocked, replayed };
  // Nothing was asked of the rail: it ended while it was being sent, another run is asking, or it is held because it may not be asked for again.
  if (!r.payout) return { workflowId, transfer: t, ...(!TERMINAL_STATES.has(t.state) && (await a.isHeld(t)) ? { waiting: 'review' as const } : {}), replayed };
  const { payoutId, status, failureReason } = r.payout;
  const outcome = status === 'settled' || status === 'failed' ? { status, ...(failureReason ? { failureReason } : {}) } : await a.keptOutcome(t, payoutId);
  // Its message may have come first and ended it: the answer then agrees, or is kept for a person.
  if (outcome) t = await a.answer(t, { payoutId, ...outcome }, now);
  return { workflowId, transfer: t, rail: 'answered', replayed };
}

export { settleKey };
/** A member's payout that has to wait moves the amount wallet → pending under this key (T-0540); `unreserveKey` reverses it, once. */
export const reserveKey = (workflowId: string): string => `${workflowId}:reserve`;
export const unreserveKey = (workflowId: string): string => `${workflowId}:unreserve`;

/** The two journals a payout posts (T-1997). `reversed` is read from `reverses_id`, so a reversal under any key counts. */
interface PayoutJournal {
  id: string;
  reversed: boolean;
  /** The journal that reversed it. */
  reversalId: string | null;
}
type PayoutJournals = Partial<Record<'reserve' | 'settle', PayoutJournal>>;
const payoutJournals = async (db: Pick<SqlClient, 'query'>, payout: Transfer): Promise<PayoutJournals> => {
  const settle = settleKey(payout.idempotencyKey);
  const rows = (await db.query<{ key: string; id: string; reversal_id: string | null }>(
    `select j.idempotency_key as key, j.id, r.id as reversal_id from ledger.journal j left join ledger.journal r on r.reverses_id = j.id where j.idempotency_key = any($1::text[])`,
    [[reserveKey(payout.idempotencyKey), settle]],
  )).rows;
  return Object.fromEntries(rows.map((x) => [x.key === settle ? 'settle' : 'reserve', { id: x.id, reversed: x.reversal_id !== null, reversalId: x.reversal_id }]));
};
const standing = (j: PayoutJournal | undefined): j is PayoutJournal => j !== undefined && !j.reversed;
/** The payout's own row, `for update`, before the balance rows; the journals read after it are what the others committed. */
const lockedPayout = async (tx: SqlClient, payout: Transfer): Promise<{ state: TransferState | 'missing'; posted: PayoutJournals }> => {
  const row = (await tx.query<{ state: TransferState }>('select state from ops.transfer where id = $1 for update', [payout.id])).rows[0];
  return { state: row?.state ?? 'missing', posted: await payoutJournals(tx, payout) };
};
/** Thrown by the guard of a reversal: the money it would give back belongs to a closed account (T-1925). */
class PayerClosed extends DomainError {
  constructor() {
    super('IDEMPOTENCY_CONFLICT', 'The account that paid is closed');
  }
}
const conflict = (detail: string) => new DomainError('IDEMPOTENCY_CONFLICT', detail);
const isConflict = (e: unknown): boolean => e instanceof DomainError && e.code === 'IDEMPOTENCY_CONFLICT';
const isShort = (e: unknown): boolean => e instanceof DomainError && e.code === 'INSUFFICIENT_FUNDS';
/** Thrown by a guard when a journal was posted or reversed after the caller read them: the caller reads again and decides again. */
class JournalsMoved extends DomainError {
  constructor() {
    super('IDEMPOTENCY_CONFLICT', 'The payout changed meanwhile; try again');
  }
}
/** Each journal is posted once and reversed once, so a caller that reads again this many times has seen them all. */
const REREADS = 4;

/** The guard of the reserve: only for a payout that has not ended and was not sent. */
const reserveGuard = (payout: Transfer) => async (tx: SqlClient): Promise<void> => {
  const { state, posted } = await lockedPayout(tx, payout);
  if (state === 'missing' || TERMINAL_STATES.has(state) || posted.settle) throw conflict(`Cannot reserve for a payout that is ${posted.settle ? 'sent' : state}`);
};
/**
 * The guard of the payout journal: only for a payout that has not ended and does not cool off, whose reserve, when it has one, stands. It pays from
 * the reserve or from the wallet as the caller read it (`reserved`); a reserve posted since sends the caller back.
 */
const sendGuard = (payout: Transfer, reserved: boolean) => async (tx: SqlClient): Promise<void> => {
  const { state, posted } = await lockedPayout(tx, payout);
  if (state === 'missing' || state === 'pending_hold' || TERMINAL_STATES.has(state)) throw conflict(`Cannot send a payout that is ${state}`);
  if (posted.reserve?.reversed) throw conflict('The reserve of this payout was returned');
  if ((posted.reserve !== undefined) !== reserved) throw new JournalsMoved();
};
/**
 * The guard of a journal that debits an institution's master (the ledger's own balance check is of wallets): the caller's `guard`, then the balance,
 * under the master's lock. The master is credit-normal: its ledger balance is negative while it holds money, and the debit must not take it past zero.
 */
const masterGuard = (master: string, amount: Money, guard: (tx: SqlClient) => Promise<void>) => async (tx: SqlClient): Promise<void> => {
  await guard(tx);
  const b = await tx.query<{ balance: string }>('select coalesce(balance_minor, 0)::text as balance from ops.account_balance where account_id = $1', [master]);
  if (BigInt(b.rows[0]?.balance ?? '0') + amount.minor > 0n) throw new DomainError('INSUFFICIENT_FUNDS', 'Not enough in the institution account for this payout');
};
/** When an ending may be recorded, read under the row's lock. Every ending is of a live payout. */
type MayEnd = (state: TransferState, posted: PayoutJournals) => boolean;
/** A person or the clock ends a payout only before it was sent: after that only the rail's answer does (T-1907). */
const UNSENT: MayEnd = (_state, posted) => !posted.settle;
const COOLING_OFF: MayEnd = (state, posted) => state === 'pending_hold' && !posted.settle;
/** Its funds are missing only when no other run has reserved or sent them. */
const UNFUNDED: MayEnd = (_state, posted) => !posted.settle && !posted.reserve;

interface Deps {
  db: Database;
  port: PayoutPort;
  ledger: PostgresLedger;
  accounts: AccountService;
  transfers: TransferService;
  approvals: ApprovalService;
  noticeGate: Pick<NoticeGate, 'send'>;
  flags: FeatureFlags;
  provider: string;
  /** An institution's payout waits on its KYB decision (T-0621); a member's does not. */
  kyb: Pick<KybGate, 'require' | 'allows'>;
  /** An institution pays out only to its own verified account (T-0623, REQ-INS-012). */
  payoutAccounts: Pick<PayoutAccounts, 'requirePayee' | 'active'>;
  /** The requester's account recovery hold, and for an institution's payout their staff row, read before it is sent (T-2026). */
  identity: Pick<IdentityRepository, 'getRestriction'>;
  staffOf: StaffOf;
}

interface PayeeRow {
  id: string;
  iban: string;
  iban_last4: string;
  name: string;
  bank_code: string | null;
  first_settled_at: string | Date | null;
}

export class PayoutService implements PayoutActivities {
  private readonly d: Deps;
  constructor(d: Deps) {
    this.d = d;
  }

  /** What the reads of the payouts the bank has work with (`follow.ts`, T-2020). */
  reads(): Pick<Deps, 'db' | 'port' | 'transfers' | 'provider'> {
    return this.d;
  }

  async requireOn(): Promise<void> {
    if (!(await this.d.flags.isOn(PAYOUT_FLAG))) throw new DomainError('FEATURE_OFF', 'Payouts are not enabled');
  }

  /** POST /payouts: the flag, the payee (ours and the vendor's), the purse, then the workflow. */
  async request(partyId: string, body: unknown, key: string, now: Date, source: PayoutSource = { kind: 'member' }): Promise<PayoutView & { newPayee: boolean }> {
    await this.requireOn();
    // An institution pays out only while its KYB decision opens payouts (T-0621).
    if (source.kind === 'institution') {
      try {
        await this.d.kyb.require(partyId, 'payouts');
      } catch (e) {
        // A repeat refused here ends the payout under its key that is not yet approved (T-2231).
        if (e instanceof DomainError && e.code === 'FEATURE_OFF') await this.endRefusedRepeat(partyId, key, now);
        throw e;
      }
    }
    const existing = await this.d.transfers.byKey(key);
    if (existing) {
      if (existing.kind !== 'payout' || existing.fromPartyId !== partyId) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This Idempotency-Key already names another operation');
      // An ended payout is answered as it ended, also one that ended with no payee recorded.
      // So is one with no requester recorded: whoever repeats it does not become its requester (T-2026).
      if (this.d.transfers.isTerminal(existing) || !(await this.hasRequester(existing))) return { ...(await this.view(existing)), newPayee: false };
      const input = await this.inputFor(existing);
      return { ...(await this.view((await runPayout(this, input, key, now, true)).transfer)), newPayee: false };
    }
    const b = (body ?? {}) as { payee?: { iban?: unknown; name?: unknown }; amount?: unknown; reference?: unknown };
    const check = checkPayee({ iban: b.payee?.iban, name: b.payee?.name });
    if (!check.ok) throw new DomainError('VALIDATION_FAILED', 'The payee could not be validated', { problems: check.problems });
    if (source.kind === 'institution') await this.d.payoutAccounts.requirePayee(partyId, check.iban, key, now);
    let amount: Money;
    try {
      amount = fromWire(b.amount as { minor: string; currency: string });
    } catch {
      throw new DomainError('VALIDATION_FAILED', 'amount must be { minor, currency }');
    }
    if (amount.currency !== 'ILS') throw new DomainError('VALIDATION_FAILED', 'Payouts are in ILS');
    if (amount.minor <= 0n) throw new DomainError('VALIDATION_FAILED', 'Amount must be positive');
    if (typeof b.reference !== 'string' || !b.reference.trim() || b.reference.length > 64) throw new DomainError('VALIDATION_FAILED', 'reference is required (up to 64 characters)');
    // An institution pays out only what its own account holds (T-0613); never below zero.
    const available = source.kind === 'institution' ? (await this.d.accounts.institutionBalance(partyId, 'ILS')).minor : (await this.d.accounts.purses(partyId)).find((p) => p.currency === 'ILS')!.available.minor;
    if (available < amount.minor) throw new DomainError('INSUFFICIENT_FUNDS', source.kind === 'institution' ? 'Not enough in the institution account for this payout' : 'Not enough in the purse for this payout', { available: available.toString(), currency: 'ILS' });
    this.refuseUnapprovable(source, amount);
    const { payee, isNew } = await this.ensurePayee(partyId, check, now);
    const input: PayoutInput = { partyId, source, payeeId: payee.id, payee: { iban: payee.iban, name: payee.name }, amount, reference: b.reference.trim() };
    const run = await runPayout(this, input, key, now, true);
    return { ...(await this.view(run.transfer)), newPayee: isNew };
  }

  /** This institution's payout under the key, when it is open and unapproved, ends under its row's lock (`endRefused`). Any other is left as it stands. */
  private async endRefusedRepeat(institutionId: string, key: string, now: Date): Promise<void> {
    const t = await this.d.transfers.byKey(key);
    if (t?.kind !== 'payout' || t.fromPartyId !== institutionId) return;
    await this.d.db.transaction(async (tx) => {
      const { state, posted } = await lockedPayout(tx, t);
      if (state === 'missing' || TERMINAL_STATES.has(state)) return;
      const found = await this.d.approvals.find('payout', t.id, tx);
      if (!found?.approvals) await this.endRefused(tx, t.id, posted, found?.id, 'refused at a repeat of its request', now);
    });
  }

  /**
   * Ends a payout refused before its approval, and closes its request, on the transaction that holds its row. Money set aside or sent is not
   * returned here: such a payout is left as it is.
   */
  private async endRefused(tx: SqlClient, transferId: string, posted: PayoutJournals, requestId: string | undefined, reason: string, now: Date): Promise<void> {
    if (posted.settle || posted.reserve) return;
    await this.on(tx).d.transfers.apply(transferId, 'fail', now, { failureCode: 'PAYOUT_FAILED' satisfies FailureCode, reason });
    if (requestId) await this.d.approvals.expire(requestId, now, tx);
  }

  /**
   * A member has no second approver to ask: a payout that would need one is refused at request time rather than left waiting for nobody
   * (T-0545, F42). An institution's has its finance staff.
   */
  private refuseUnapprovable(source: PayoutSource, amount: Money): void {
    if (source.kind === 'member' && approversRequired('payout', amount) > 1) {
      throw new DomainError('VALIDATION_FAILED', 'A payout this size needs a second approver, which a member payout does not have', { limit: { minor: SECOND_APPROVER_THRESHOLD_MINOR[amount.currency].toString(), currency: amount.currency } });
    }
  }

  /** Our checks, then the vendor's (name against the account). A payee seen before is not re-asked. */
  private async ensurePayee(partyId: string, check: PayeeCheck, now: Date): Promise<{ payee: PayeeRow; isNew: boolean }> {
    const found = await this.d.db.query<PayeeRow>('select id, iban, iban_last4, name, bank_code, first_settled_at from ops.payee where party_id = $1 and iban = $2', [partyId, check.iban]);
    if (found.rows[0]) return { payee: found.rows[0], isNew: found.rows[0].first_settled_at === null };
    let v;
    try {
      v = await this.d.port.validatePayee({ iban: check.iban, name: check.name });
    } catch (e) {
      throw mapPayoutError(e);
    }
    if (!v.valid) throw new DomainError('VALIDATION_FAILED', 'The bank did not recognise this payee', { problems: payeeProblems(v.reasons) });
    const id = uuidv7(now);
    await this.d.db.query(
      `insert into ops.payee (id, party_id, iban, iban_last4, name, bank_code, validated_at, created_at) values ($1, $2, $3, $4, $5, $6, $7, $7) on conflict (party_id, iban) do nothing`,
      [id, partyId, check.iban, check.last4, check.name, v.bankCode ?? check.bankCode ?? null, now],
    );
    const row = (await this.d.db.query<PayeeRow>('select id, iban, iban_last4, name, bank_code, first_settled_at from ops.payee where party_id = $1 and iban = $2', [partyId, check.iban])).rows[0]!;
    return { payee: row, isNew: true };
  }

  // ---- activities ----

  async begin(input: PayoutInput, workflowId: string, now: Date): Promise<Transfer> {
    // An institution's requester, and its payee, are written with the transfer (T-2026): a run that stops right after it can still go on, under
    // that person's name. A call that finds the transfer writes neither.
    const source = input.source;
    const record = source.kind === 'institution'
      ? async (tx: SqlClient, id: string) => {
          await putMarker(tx, { kind: REQUESTER_KIND, subjectId: id, value: `${source.requesterRole} ${source.requestedBy}` });
          await putMarker(tx, { kind: PAYEE_KIND, subjectId: id, value: input.payeeId });
        }
      : undefined;
    const t = await this.d.transfers.create({ idempotencyKey: workflowId, kind: 'payout', fromPartyId: input.partyId, amount: input.amount, note: input.reference }, now, undefined, record);
    // T-1906: the transfer answered under the key must be this payer's payout, for this amount and reference, before anything is stored
    // beside it or driven. The first payee recorded stands.
    if (t.kind !== 'payout' || t.fromPartyId !== input.partyId) throw keyTaken();
    if (t.amount.minor !== input.amount.minor || t.amount.currency !== input.amount.currency || (t.note ?? '') !== input.reference) throw keyTaken();
    if (!(await putMarker(this.d.db, { kind: PAYEE_KIND, subjectId: t.id, seq: 0, value: input.payeeId })) && (await getMarker(this.d.db, PAYEE_KIND, t.id)) !== input.payeeId) throw keyTaken();
    // An institution payout's approval is asked for now, before any cool-off, in the name of the requester recorded with the
    // transfer (T-2026). The request counts as their approval; a cool-off still keeps a second approver from deciding until it ends.
    // One that has ended is asked for no more.
    if (input.source.kind === 'institution' && !this.d.transfers.isTerminal(t) && (await this.hasRequester(t))) {
      try {
        await this.requestApproval(t, input, now);
      } catch (e) {
        // Another run has just written the requester's approval, or has ended the payout and closed its request.
        const current = (await this.d.transfers.get(t.id))!;
        if (e instanceof RequestRefused || !isConflict(e) || !((await this.d.approvals.find('payout', t.id))?.approvals || this.d.transfers.isTerminal(current))) throw e;
        return current;
      }
    }
    return t;
  }

  async needsCoolOff(input: PayoutInput): Promise<boolean> {
    if (input.amount.minor <= COOL_OFF_THRESHOLD_MINOR) return false;
    const r = await this.d.db.query<{ first_settled_at: string | null }>('select first_settled_at from ops.payee where id = $1', [input.payeeId]);
    return (r.rows[0]?.first_settled_at ?? null) === null;
  }

  async coolOff(transfer: Transfer, now: Date): Promise<Transfer> {
    let t = transfer;
    for (let read = 1; ; read += 1) {
      // Another run took the step, or the payout ended: answered as it stands.
      if (t.state !== 'created' && t.state !== 'submitted') return t;
      try {
        if (t.state === 'created') t = await this.d.transfers.apply(t.id, 'submit', now, { reason: 'cooling off' });
        return await this.d.transfers.apply(t.id, 'hold', now, {
          holdReleasesAt: new Date(now.getTime() + COOL_OFF_MS),
          reason: 'new payee over the threshold (REQ-PO-002)',
          // The rail settles a payout it has, and a held one cannot settle.
          guard: async (tx, current) => {
            if ((await payoutJournals(tx, current)).settle) throw conflict('This payout was already sent');
          },
        });
      } catch (e) {
        if (!isConflict(e) || read === REREADS || (await payoutJournals(this.d.db, t)).settle) throw e;
        t = (await this.d.transfers.get(t.id))!;
      }
    }
  }

  async release(transfer: Transfer, now: Date): Promise<Transfer | undefined> {
    try {
      return await this.d.transfers.apply(transfer.id, 'release_hold', now, {
        reason: 'cooling off over',
        guard: async (tx, current) => {
          if ((await payoutJournals(tx, current)).reserve?.reversed) throw conflict('The reserve of this payout was returned');
        },
      });
    } catch (e) {
      const over = isConflict(e) ? await this.over(transfer, now) : undefined;
      if (over) return over;
      if (isConflict(e) && (await this.d.transfers.get(transfer.id))?.state === 'pending') return undefined;
      throw e;
    }
  }

  /** After a refusal: the payout as another run ended it, or is ending it (that end is finished here). Any other error stands. */
  private async endedOr(e: unknown, transfer: Transfer, now: Date): Promise<Transfer> {
    const over = isConflict(e) ? await this.over(transfer, now) : undefined;
    if (!over) throw e;
    return over;
  }

  /** The payout when it has ended or its ending began; undefined while it is live. */
  private async over(transfer: Transfer, now: Date): Promise<Transfer | undefined> {
    const t = (await this.finishReturned(transfer, now)) ?? (await this.d.transfers.get(transfer.id))!;
    return this.d.transfers.isTerminal(t) ? t : undefined;
  }

  async approved(transfer: Transfer, input: PayoutInput, now: Date): Promise<boolean | undefined> {
    try {
      return (await this.requestApproval(transfer, input, now)).status === 'approved';
    } catch (e) {
      // The request of a payout that ended meanwhile is closed: there is nothing left to approve.
      if (isConflict(e) && (((await this.d.approvals.find('payout', transfer.id))?.approvals ?? 0) > 0 || TERMINAL_STATES.has((await this.d.transfers.get(transfer.id))!.state))) return undefined;
      throw e;
    }
  }

  async hasRequester(transfer: Transfer): Promise<boolean> {
    return (await this.sourceOf(transfer)) !== undefined;
  }

  async blocked(transfer: Transfer, now: Date): Promise<SendBlock | undefined> {
    const source = await this.sourceOf(transfer);
    return source ? (await this.requestCheck(transfer, source, now))() : undefined;
  }

  /**
   * The check of a payout's request, in two steps: what other services keep (the recovery hold, the verified account) is read now; the
   * requester's staff row, locked, and the KYB decision with its hold are read by the answer, on `tx` when one is given (T-2166).
   */
  private async requestCheck(transfer: Transfer, source: PayoutSource, now: Date): Promise<(tx?: SqlClient) => Promise<SendBlock | undefined>> {
    const institutionId = transfer.fromPartyId!;
    const requester = source.kind === 'institution' ? source.requestedBy : institutionId;
    const hold = await this.d.identity.getRestriction(requester);
    if (hold && Date.parse(hold.until) > now.getTime()) return async () => 'recovery_hold';
    if (source.kind === 'member') return async () => undefined;
    const verified = await this.toVerifiedAccount(institutionId, transfer.id);
    return async (tx) => {
      const staff = await this.d.staffOf(requester, tx);
      if (staff?.institutionId !== institutionId || staff.role !== 'finance') return 'not_finance_staff';
      if (!(await this.d.kyb.allows(institutionId, 'payouts', tx))) return 'kyb_closed';
      return verified ? undefined : 'account_changed';
    };
  }

  /** The payout's payee is the institution's verified payout account as it stands now. A payout with no payee recorded cannot be sent at all. */
  private async toVerifiedAccount(institutionId: string, transferId: string): Promise<boolean> {
    const payeeId = await this.payeeIdOf(transferId);
    if (payeeId === undefined) return true;
    const payee = (await this.d.db.query<{ iban: string }>('select iban from ops.payee where id = $1', [payeeId])).rows[0];
    return payee?.iban === (await this.d.payoutAccounts.active(institutionId))?.iban;
  }

  /** The rail was asked for this payout (an attempt is recorded before each call) or has it: from then it is followed whatever the checks and the flag say, except that no call goes to an account that is not the verified one. */
  private async asked(transfer: Transfer, db: Pick<SqlClient, 'query'> = this.d.db): Promise<boolean> {
    const r = await db.query<{ asked: boolean }>(
      `select exists (select 1 from ops.workflow_marker where kind = $1 and subject_id = $2) or exists (select 1 from ops.external_ref where entity_type = 'transfer' and entity_id = $3) as asked`,
      [ATTEMPT_KIND, transfer.id, transfer.id],
    );
    return r.rows[0]!.asked;
  }

  async atRail(transfer: Transfer): Promise<boolean> {
    // Any provider's ref counts: a payout the old rail took before the market changed provider is at a rail, and sending it again on the new one could pay twice.
    return (await this.d.db.query(`select 1 from ops.external_ref where entity_type = 'transfer' and entity_id = $1`, [transfer.id])).rows.length > 0;
  }

  async recordSent(transfer: Transfer, now: Date, reason = 'the rail has it'): Promise<Transfer> {
    const journalId = transfer.journalId ? undefined : await this.journalIdOf(settleKey(transfer.idempotencyKey));
    return journalId ? this.markSent(transfer, journalId, now, reason) : transfer;
  }

  async finishReturned(transfer: Transfer, now: Date): Promise<Transfer | undefined> {
    const posted = await payoutJournals(this.d.db, transfer);
    const refused = await this.refused(transfer);
    if (!posted.settle?.reversed && !posted.reserve?.reversed && !refused) return undefined;
    const t = (await this.d.transfers.get(transfer.id))!;
    if (this.d.transfers.isTerminal(t)) return t;
    // Only the reserve went back, so nothing was sent: the member's cancel, or an approval that was refused or ran out.
    if (!posted.settle) return t.state === 'pending_hold' ? this.endCancelled(t, now) : ((await this.expireIfDue(t, now)) ?? this.failUnsent(t, 'PAYOUT_FAILED', now, 'the money had gone back'));
    if (t.state === 'created') await this.markSent(t, posted.settle.id, now, 'the money had gone back');
    return this.fail(t, refused ? 'INVALID_PAYEE' : 'PAYOUT_FAILED', now, 'the money had gone back');
  }

  /** The rail refused the payout's only attempt, and it is closed to further ones. */
  private async refused(transfer: Transfer): Promise<boolean> {
    return (await this.d.db.query(`select 1 from ops.workflow_marker where kind = $1 and subject_id = $2 and value = $3`, [ATTEMPT_KIND, transfer.id, REFUSED])).rows.length > 0;
  }

  /**
   * Takes the next attempt's row before the rail is called. Not taken when a refusal has closed the payout to further attempts, or when an attempt is
   * recorded and the payout may no longer be asked for a second time: `under_way` while that attempt may still have its answer to come.
   */
  private async takeAttempt(transfer: Transfer, mayRepeat: boolean, now: Date): Promise<'taken' | 'refused' | 'under_way' | 'too_old'> {
    for (;;) {
      const r = await this.d.db.query<{ seq: number; closed: boolean; last: string | null }>(
        `select coalesce(max(seq) + 1, 0)::int as seq, coalesce(bool_or(value = $3), false) as closed, (array_agg(value order by seq desc))[1] as last from ops.workflow_marker where kind = $1 and subject_id = $2`,
        [ATTEMPT_KIND, transfer.id, REFUSED],
      );
      const { seq, closed, last } = r.rows[0]!;
      if (closed) return 'refused';
      if (seq > 0 && !mayRepeat) return now.getTime() - Date.parse(last?.split(' ')[1] ?? '') < RETRY_AFTER_MS ? 'under_way' : 'too_old';
      if (await putMarker(this.d.db, { kind: ATTEMPT_KIND, subjectId: transfer.id, seq, value: `${this.d.provider} ${now.toISOString()}` })) return 'taken';
    }
  }

  /** The provider the payout journal names: written before the first call, and the only one ever asked for this payout. */
  private async providerOf(transfer: Transfer): Promise<string | undefined> {
    const r = await this.d.db.query<{ provider: string | null }>(`select metadata->>'provider' as provider from ledger.journal where idempotency_key = $1`, [settleKey(transfer.idempotencyKey)]);
    return r.rows[0]?.provider ?? undefined;
  }

  async isHeld(transfer: Transfer): Promise<boolean> {
    return (await getMarker(this.d.db, HELD_KIND, transfer.id)) !== undefined;
  }

  current(transfer: Transfer): Promise<Transfer | undefined> {
    return this.d.transfers.get(transfer.id);
  }

  /**
   * After a rail call with no usable answer: the rail has been asked once more (it may have taken the payout and lost its answer, or be
   * back), and a payout with no reference recorded is held once 30 minutes have passed since its first attempt.
   */
  private async holdIfUnknown(transfer: Transfer, e: unknown, now: Date): Promise<void> {
    const t = await this.d.transfers.get(transfer.id);
    if (!t || this.d.transfers.isTerminal(t) || (await this.isHeld(t)) || (await this.atRail(t))) return;
    if ((await payoutJournals(this.d.db, t)).settle?.reversed) return;
    // The payout journal is posted before the rail is first asked: without it the rail cannot have the payout. Its time is the first
    // attempt's (the transfer's own age would count a cool-off or an approval wait).
    const first = await this.d.db.query<{ effective_at: string | Date }>(`select effective_at from ledger.journal where idempotency_key = $1`, [settleKey(t.idempotencyKey)]);
    if (!first.rows[0] || now.getTime() - new Date(first.rows[0].effective_at).getTime() < STRANDED_AFTER_MS) return;
    await this.hold(t, 'no_answer', now, e);
  }

  /**
   * Opens the payout's case, under its row's lock: one under the payout's key, whatever its reason, and one of its own for `stopped`, for
   * `not_allowed` and for `account_closed`, so that none hides another. `none`, and nothing opened, for a payout that has ended, or whose last step (its row's, a journal's, the end of its cool-off, its approval's
   * decision or expiry) is younger than `after`. A case that is there already, open or decided, stands (`there`). `reference`: the rail's id of the payout.
   */
  async openHeldCase(transfer: Transfer, reason: HeldReason, now: Date, about: { error?: unknown; after?: number; reference?: string; check?: SendBlock | 'no_requester' } = {}): Promise<'opened' | 'there' | 'none'> {
    const { after = 0, reference, check } = about;
    const provider = (await this.providerOf(transfer)) ?? this.d.provider;
    const code = (about.error as { code?: unknown } | undefined)?.code;
    return this.d.db.transaction(async (tx) => {
      const { state, posted } = await lockedPayout(tx, transfer);
      if (state === 'missing' || TERMINAL_STATES.has(state)) return 'none';
      if (reason === 'not_allowed' && !(await this.waitsSetAside(tx, transfer, posted, now))) return 'none';
      if (after > 0) {
        const last = await tx.query<{ at: string | Date }>(
          `select greatest(t.updated_at, t.hold_releases_at, a.decided_at, case when a.expires_at <= $3 then a.expires_at end,
                    (select max(j.effective_at) from ledger.journal j where j.idempotency_key = any($2::text[]))) as at
             from ops.transfer t left join ops.approval_request a on a.kind = 'payout' and a.subject = t.id::text where t.id = $1`,
          [transfer.id, [reserveKey(transfer.idempotencyKey), settleKey(transfer.idempotencyKey)], now],
        );
        if (now.getTime() - new Date(last.rows[0]!.at).getTime() < after) return 'none';
      }
      const opened = await openCase(tx, {
        kind: HELD_CASE,
        dedupeKey: `${HELD_CASE}:${transfer.id}${reason === 'stopped' || reason === 'not_allowed' || reason === 'account_closed' ? `:${reason}` : ''}`,
        severity: 'high',
        payload: { reason, ...(check ? { check } : {}), transferId: transfer.id, amount: toWire(transfer.amount), provider, ...(reference ? { reference } : {}), ...(typeof code === 'string' && ERROR_CODE.test(code) ? { code } : {}), runbook: 'RUN-01', summary: `A payout for a person to check (${reason.replace(/_/g, ' ')})` },
        now,
      });
      return opened ? 'opened' : 'there';
    });
  }

  /**
   * A payout not allowed goes to a person when its money has been set aside for a day and the rail was never asked for it (T-2026). Read under
   * the payout's row lock: one sent, or whose ending began, since the caller's look gets no case.
   */
  private async waitsSetAside(tx: SqlClient, transfer: Transfer, posted: PayoutJournals, now: Date): Promise<boolean> {
    const aside = posted.reserve ?? posted.settle;
    if (!standing(aside) || posted.settle?.reversed || (await this.asked(transfer, tx))) return false;
    const at = (await tx.query<{ effective_at: string | Date }>('select effective_at from ledger.journal where id = $1', [aside.id])).rows[0]!.effective_at;
    return now.getTime() - new Date(at).getTime() >= NOT_ALLOWED_AFTER_MS;
  }

  /**
   * Holds a payout for a person: the case, the transfer recorded as sent, the marker, then the notice (T-2007). A run that stops before the
   * marker leaves the sweep still asking for the payout (the case is deduped); one that stops after it leaves the notice to `toBeTold`. The
   * marker does not wait for the provider of a push. A fresh payout is recorded `submitted`, which the sweep asks for while it has no
   * reference; a cooled-off one (`pending`) gets no journal id here, because the sweep leaves a `pending` payout that has one.
   */
  private async hold(transfer: Transfer, reason: HeldReason, now: Date, e?: unknown): Promise<Transfer> {
    // Ended by the rail's message meanwhile: nothing to hold.
    if ((await this.openHeldCase(transfer, reason, now, { error: e })) === 'none') return (await this.d.transfers.get(transfer.id))!;
    let t = (await this.d.transfers.get(transfer.id))!;
    if (t.state === 'created' || t.state === 'submitted') t = await this.recordSent(t, now, 'held: the outcome at the rail is not known');
    // The same, after the case.
    if (this.d.transfers.isTerminal(t)) return t;
    await putMarker(this.d.db, { kind: HELD_KIND, subjectId: t.id, value: NOTICE_DUE });
    // The value that stands: the first hold's.
    if ((await getMarker(this.d.db, HELD_KIND, t.id)) === NOTICE_DUE) await this.tellHeld(t, now);
    return t;
  }

  /** Held payouts, not ended, whose notice no run has taken: a run stopped between the marker and the claim. Oldest hold first. */
  toBeTold(limit = 100): Promise<Transfer[]> {
    return this.untold(HELD_KIND, TOLD_KIND, ['submitted', 'pending'], limit);
  }

  /** Failed payouts whose notice no run has taken five minutes after they failed (T-2005). Oldest first. One that failed with no marker is not among them. */
  failedToBeTold(now: Date, limit = 100): Promise<Transfer[]> {
    return this.untold(FAILED_KIND, FAILED_TOLD_KIND, ['failed'], limit, new Date(now.getTime() - RETRY_AFTER_MS));
  }

  private async untold(due: string, claim: string, states: readonly TransferState[], limit: number, before: Date | null = null): Promise<Transfer[]> {
    const r = await this.d.db.query<{ id: string }>(
      `select t.id from ops.workflow_marker h join ops.transfer t on t.id = h.subject_id
        where h.kind = $3 and h.seq = 0 and h.value = '${NOTICE_DUE}' and t.kind = 'payout' and t.market = $1 and t.state = any($5::text[])
          and ($6::timestamptz is null or t.updated_at <= $6)
          and not exists (select 1 from ops.workflow_marker c where c.kind = $4 and c.subject_id = h.subject_id and c.seq = 0)
        order by h.created_at, h.subject_id limit $2`,
      [this.d.transfers.market, limit, due, claim, states, before],
    );
    return this.d.transfers.getMany(r.rows.map((row) => row.id));
  }

  /**
   * Tells the payer of a held payout that it is being checked, once: true when this call took the notice. A payout that has ended is left to the
   * notice of its end. A notice that fails is not asked for again, since the provider may have it; the payout reads as being checked either way.
   */
  async tellHeld(transfer: Transfer, now: Date): Promise<boolean> {
    const t = await this.d.transfers.get(transfer.id);
    if (!t || this.d.transfers.isTerminal(t) || !(await putMarker(this.d.db, { kind: TOLD_KIND, subjectId: t.id, value: 'taken' }))) return false;
    await this.tellPayer(t, CHECKING_TEMPLATE, 'checking', now).catch(() => noticeNotSent(CHECKING_TEMPLATE));
    return true;
  }

  /** Takes the notice of a failure: true for the one run that may ask for the push. */
  private takeFailedNotice(transfer: Transfer): Promise<boolean> {
    return putMarker(this.d.db, { kind: FAILED_TOLD_KIND, subjectId: transfer.id, value: 'taken' });
  }

  /**
   * Tells the payer of a failed payout, once: true when this call took the notice (T-2005). An approval request the payout left open is closed first, so a
   * run that stops before the notice leaves both to the sweep. A notice that fails is not asked for again, since the provider may have it.
   */
  async tellFailed(transfer: Transfer, now: Date): Promise<boolean> {
    const req = await this.d.approvals.find('payout', transfer.id);
    if (req) await this.d.approvals.expire(req.id, now);
    if (!(await this.takeFailedNotice(transfer))) return false;
    await this.tellPayer(transfer, FAILED_TEMPLATE, 'failed', now, transfer.failureCode).catch(() => noticeNotSent(FAILED_TEMPLATE));
    return true;
  }

  /** The transfer as one that went to the rail: `submitted` with its journal, or, past its cool-off (`pending`), with the journal recorded. */
  private async markSent(transfer: Transfer, journalId: string, now: Date, reason: string): Promise<Transfer> {
    // Read afresh: the rail's message (matched by key) may have moved it since the caller's read.
    const current = (await this.d.transfers.get(transfer.id))!;
    if (this.d.transfers.isTerminal(current)) return current;
    if (current.state === 'created') {
      try {
        return await this.d.transfers.apply(current.id, 'submit', now, { journalId, reason });
      } catch (e) {
        const moved = (await this.d.transfers.get(current.id))!;
        if (moved.state === 'created') throw e;
        return moved;
      }
    }
    await this.d.db.query(`update ops.transfer set journal_id = coalesce(journal_id, $2), updated_at = $3 where id = $1`, [current.id, journalId, now]);
    return (await this.d.transfers.get(current.id))!;
  }

  async expireIfDue(transfer: Transfer, now: Date): Promise<Transfer | undefined> {
    // A payout whose approval was rejected or ran out ends, a member's and an institution's alike (T-0554); an institution's finance staff see
    // it in the console's payout list.
    const req = await this.d.approvals.find('payout', transfer.id);
    if (!req) return undefined;
    const open = req.status === 'pending' || req.status === 'awaiting_second_approval';
    if (open && Date.parse(req.expiresAt) > now.getTime()) return undefined;
    if (req.status === 'approved') return undefined;
    // Fail first (this releases the reserve), mark the approval after: a crash between leaves a lapsed approval the sweep still finds.
    const code = req.status === 'rejected' ? REJECTED : APPROVAL_EXPIRED;
    const failed = await this.failUnsent(transfer, code, now, req.status === 'rejected' ? 'approval rejected' : 'approval expired');
    if (open) await this.d.approvals.expire(req.id, now);
    return failed;
  }

  // ---- the reserve (T-0540) ----

  private async journalIdOf(key: string): Promise<string | undefined> {
    return (await this.d.db.query<{ id: string }>(`select id from ledger.journal where idempotency_key = $1`, [key])).rows[0]?.id;
  }

  /**
   * A member's payout that waits (cooling off, or for an approver) moves its amount wallet → pending, so `available` drops at
   * once and the same money cannot be spent twice; the payout later posts from pending. Idempotent by key. When the purse no
   * longer holds the amount (it was spent before the reserve existed) the payout fails instead of overdrawing. An institution's
   * payout reserves master → `payout_reserve` instead (`reserveInstitution`).
   */
  async reserve(transfer: Transfer, input: PayoutInput, now: Date): Promise<Transfer | undefined> {
    // The caller's read may be older than the payout: one that ended meanwhile (failed, cancelled, settled) takes no new reserve, which
    // nothing would release.
    const fresh = await this.d.transfers.get(transfer.id);
    if (!fresh || fresh.state === 'settled' || fresh.state === 'failed' || fresh.state === 'cancelled' || fresh.state === 'reversed') return undefined;
    const key = reserveKey(transfer.idempotencyKey);
    if (await this.journalIdOf(key)) return undefined;
    if (input.source.kind === 'institution') return this.reserveInstitution(transfer, input, key, now);
    const purse = (await this.d.accounts.purses(input.partyId)).find((p) => p.currency === 'ILS');
    if ((purse?.available.minor ?? 0n) < input.amount.minor) return this.unfunded(transfer, now);
    const wallet = await this.d.accounts.memberAccount(input.partyId, 'wallet', 'ILS');
    const pending = await this.d.accounts.memberAccount(input.partyId, 'pending', 'ILS');
    try {
      // Locked and checked again inside the posting transaction (T-0544): the purse read above is the early answer, this one holds
      // when two requests for one wallet race.
      await this.d.ledger.postNoOverdraft({
        idempotencyKey: key,
        kind: PAYOUT_JOURNAL_KIND,
        transferId: transfer.id,
        effectiveAt: now,
        postings: [
          { accountId: wallet, currency: 'ILS', amountMinor: input.amount.minor },
          { accountId: pending, currency: 'ILS', amountMinor: -input.amount.minor },
        ],
        metadata: { workflowId: transfer.idempotencyKey, reason: 'payout waiting (T-0540)' },
      }, reserveGuard(transfer));
    } catch (e) {
      return this.notReserved(e, transfer, now);
    }
    return undefined;
  }

  /** After a reserve that was not posted: the money has gone, or the payout ended or was sent meanwhile and needs none. */
  private async notReserved(e: unknown, transfer: Transfer, now: Date): Promise<Transfer | undefined> {
    if (isShort(e)) return this.unfunded(transfer, now);
    if (isConflict(e)) return undefined;
    throw e;
  }

  /** Fails a payout whose money was spent before it was reserved or sent. Undefined when another run has reserved or sent it: then its money is there. */
  private async unfunded(transfer: Transfer, now: Date, code: FailureCode = 'INSUFFICIENT_FUNDS', reason = 'the funds were spent before the payout took them'): Promise<Transfer | undefined> {
    try {
      return await this.failWhen(UNFUNDED, transfer, code, now, reason);
    } catch (e) {
      if (isConflict(e)) return undefined;
      throw e;
    }
  }

  /**
   * An institution's waiting payout sets its money aside, `institution_master` → `payout_reserve` (T-0550): the master is what is
   * available, so another payout, an allowance run or the credit check no longer sees it, while the institution still owns it (the
   * statement, export and dashboard count the reserve, T-0555). The funds check runs again inside the posting transaction, under the
   * master's lock, so two payouts racing for the last of it cannot both reserve.
   */
  private async reserveInstitution(transfer: Transfer, input: PayoutInput, key: string, now: Date): Promise<Transfer | undefined> {
    const master = await this.d.accounts.institutionAccount(input.partyId, 'ILS');
    const reserve = await this.d.accounts.institutionPayoutReserveAccount(input.partyId, 'ILS');
    if ((await this.d.accounts.institutionBalance(input.partyId, 'ILS')).minor < input.amount.minor) return this.unfunded(transfer, now);
    try {
      await this.d.ledger.postNoOverdraft(
        {
          idempotencyKey: key,
          kind: PAYOUT_JOURNAL_KIND,
          transferId: transfer.id,
          effectiveAt: now,
          postings: [
            { accountId: master, currency: 'ILS', amountMinor: input.amount.minor },
            { accountId: reserve, currency: 'ILS', amountMinor: -input.amount.minor },
          ],
          // No institutionId: moving money between the institution's own accounts is not a statement or export row.
          metadata: { workflowId: transfer.idempotencyKey, reason: 'institution payout waiting (T-0550)' },
        },
        masterGuard(master, input.amount, reserveGuard(transfer)),
      );
    } catch (e) {
      return this.notReserved(e, transfer, now);
    }
    return undefined;
  }

  /**
   * The payout's approval request, made once per transfer; a later call finds the first, with its requester. The requester is the one recorded for
   * the payout, never the one a later caller names (T-2026). An institution's requester's approval is written under the payout's row lock after
   * the check the send uses (T-2166). When it does not hold, no approval is written and, in the same transaction, a payout with nothing set aside
   * ends: then `RequestRefused`. An approval another run wrote first stands, and a payout another run ended gets none.
   */
  private async requestApproval(transfer: Transfer, input: PayoutInput, now: Date) {
    const source = await this.sourceOf(transfer);
    if (!source) throw noRequester();
    const requestedBy = source.kind === 'institution' ? { partyId: source.requestedBy, role: source.requesterRole } : { partyId: input.partyId, role: 'member' };
    const scope = source.kind === 'institution' ? input.partyId : 'platform';
    const ask = (tx?: SqlClient) => this.d.approvals.request({ kind: 'payout', subject: transfer.id, scope, requestedBy, amount: input.amount, payload: { payeeLast4: input.payee.iban.slice(-4), reference: input.reference } }, now, tx ? { tx } : {});
    // A member's own counts as it is; an approval already written is not checked again.
    if (source.kind === 'member' || (await this.d.approvals.find('payout', transfer.id))?.approvals) return ask();
    const check = await this.requestCheck(transfer, source, now);
    const written = await this.d.db.transaction(async (tx) => {
      const { state, posted } = await lockedPayout(tx, transfer);
      if (state === 'missing' || TERMINAL_STATES.has(state)) throw conflict('This payout has ended');
      const found = await this.d.approvals.find('payout', transfer.id, tx);
      const blocked = found?.approvals ? undefined : await check(tx);
      if (!blocked) return { request: await ask(tx) };
      // One with money set aside is not ended: it waits, and goes to a person (`not_allowed`).
      await this.endRefused(tx, transfer.id, posted, found?.id, 'refused at the requester\'s approval', now);
      return { blocked };
    });
    if (written.blocked) throw new RequestRefused(written.blocked);
    return written.request;
  }

  async submit(transfer: Transfer, input: PayoutInput, workflowId: string, now: Date, answersRequest = false): Promise<{ transfer: Transfer; payout?: VendorPayout; blocked?: SendBlock }> {
    let t = transfer;
    // One the rail was asked for is followed and finished whatever the checks say (T-2026); a posted journal alone does not send it (T-2102).
    const blocked = (await this.asked(t)) ? undefined : await this.blocked(t, now);
    if (blocked) return { transfer: (await this.d.transfers.get(t.id))!, blocked };
    const sent = await this.postPayout(t, input, now);
    // It ended before the journal (another run's cancel, refusal or expiry), or while an earlier journal was being answered: the rail is not asked.
    const back = await this.over(t, now);
    if (back) return { transfer: back };
    if (!sent) return { transfer: (await this.d.transfers.get(t.id))! };
    const { journal, askedBefore } = sent;
    // Another run had the rail's answer since this one read the payout: it is not asked for again.
    if (await this.atRail(t)) return { transfer: await this.recordSent(t, now) };
    // An unanswered attempt made on one provider is never made on another: a person decides.
    if (((await this.providerOf(t)) ?? this.d.provider) !== this.d.provider) {
      return { transfer: await this.hold(t, 'other_provider', now) };
    }
    // Read again right before the call. With no reference, an attempt recorded before may have reached the bank: a payout whose account is no longer
    // the verified one is neither asked for nor returned; a person decides.
    if (input.source.kind === 'institution' && !(await this.toVerifiedAccount(input.partyId, t.id))) {
      return { transfer: await this.hold(t, 'account_changed', now) };
    }
    const attempt = await this.takeAttempt(t, now.getTime() - Date.parse(journal.effectiveAt) < ASK_AGAIN_WITHIN_MS, now);
    // Refused and closed by another run since the check above.
    if (attempt === 'refused') return { transfer: (await this.finishReturned(t, now))! };
    if (attempt === 'under_way') return { transfer: (await this.d.transfers.get(t.id))! };
    if (attempt === 'too_old') {
      // The attempt recorded may be another run's, answered since.
      if (await this.atRail(t)) return { transfer: await this.recordSent(t, now) };
      return { transfer: await this.hold(t, 'too_old_to_ask', now) };
    }
    let payout: VendorPayout;
    try {
      payout = await this.d.port.createPayout({ payee: input.payee, amount: input.amount, reference: input.reference }, workflowId);
    } catch (e) {
      if (e instanceof PayoutError && e.code === 'PROVIDER_UNAVAILABLE') {
        // The rail is down: the money is reserved on the journal and the same key retries the pull.
        // Past a cool-off (`pending`) the journal is not recorded on the transfer, which is what keeps the sweep asking.
        if (t.state !== 'pending' && !t.journalId) await this.markSent(t, journal.id, now, 'vendor unavailable; retry');
        await this.holdIfUnknown(t, e, now);
        throw mapPayoutError(e);
      }
      if (e instanceof PayoutError && e.code === 'INVALID_PAYEE') {
        // Only a refusal of the only attempt returns the money: another one, whose answer was never had or is still to come, is for a
        // person (T-1907). Taking the next seq decides it, so no attempt can start after it.
        const only = !askedBefore && (await putMarker(this.d.db, { kind: ATTEMPT_KIND, subjectId: t.id, seq: 1, value: REFUSED }));
        if (!only) {
          await this.hold(t, 'refused_later', now, e);
          throw mapPayoutError(e);
        }
        await this.markSent(t, journal.id, now, 'refused by the rail');
        const failed = await this.end(t, 'fail', now, { failureCode: 'INVALID_PAYEE', reason: 'refused by the rail', refused: true });
        if (failed) {
          // A request is told by this answer, not by a notice (one whose claim is not written gets the sweep's); a refusal the worker met is told of by a notice.
          await (answersRequest ? this.takeFailedNotice(failed) : this.tellFailed(failed, now)).catch(() => answersRequest || noticeNotSent(FAILED_TEMPLATE));
        } else {
          const ended = (await this.d.transfers.get(t.id))!;
          if (ended.state === 'settled') {
            await this.keepDiffering(ended, 'failed', now, { transferId: t.id, amount: toWire(t.amount), code: e.code });
            return { transfer: ended };
          }
        }
        throw mapPayoutError(e);
      }
      await this.holdIfUnknown(t, e, now);
      throw mapPayoutError(e);
    }
    await linkRef(this.d.db, { entityType: 'transfer', entityId: t.id, provider: this.d.provider, externalId: payout.payoutId });
    // A payout that cooled off is already past 'submitted' (pending after the hold); it keeps the journal id and
    // waits for the rail's webhook there. A fresh one moves to submitted now.
    t = await this.markSent(t, journal.id, now, 'sent to the rail');
    return { transfer: t, payout };
  }

  /**
   * The payout journal, from the reserve when there is one: a member's that waited posts from `pending`, an institution's from its payout reserve
   * (T-0550); one that did not wait posts from the wallet or the master, while it holds the amount (T-2000), and else fails here. `askedBefore`: it
   * was there already, so an earlier attempt may have reached the rail. Undefined when the payout may not be sent.
   */
  private async postPayout(transfer: Transfer, input: PayoutInput, now: Date): Promise<{ journal: PostedJournal; askedBefore: boolean } | undefined> {
    const institution = input.source.kind === 'institution';
    const workflowId = transfer.idempotencyKey;
    const partner = await this.d.accounts.systemAccount('partner_settlement', 'ILS');
    for (let read = 1; ; read += 1) {
      const posted = await payoutJournals(this.d.db, transfer);
      const reserved = posted.reserve !== undefined;
      const from = institution
        ? reserved
          ? await this.d.accounts.institutionPayoutReserveAccount(input.partyId, 'ILS')
          : await this.d.accounts.institutionAccount(input.partyId, 'ILS')
        : await this.d.accounts.memberAccount(input.partyId, reserved ? 'pending' : 'wallet', 'ILS');
      try {
        const guard = sendGuard(transfer, reserved);
        const journal = await this.d.ledger.postNoOverdraft({
          idempotencyKey: settleKey(workflowId),
          kind: PAYOUT_JOURNAL_KIND,
          transferId: transfer.id,
          effectiveAt: now,
          postings: [
            { accountId: from, currency: 'ILS', amountMinor: input.amount.minor },
            { accountId: partner, currency: 'ILS', amountMinor: -input.amount.minor },
          ],
          // An institution's payout carries its id, so the monthly export reads it (T-0527), and the payee's name for that row.
          metadata: { workflowId, payeeId: input.payeeId, payeeLast4: input.payee.iban.slice(-4), reference: input.reference, provider: this.d.provider, ...(institution ? { institutionId: input.partyId, payeeName: input.payee.name } : {}) },
        }, institution && !reserved ? masterGuard(from, input.amount, guard) : guard);
        return { journal, askedBefore: posted.settle !== undefined };
      } catch (e) {
        const short = isShort(e);
        if (short && (await this.unfunded(transfer, now))) return undefined;
        // Not failed for funds: another run has reserved or sent it, which the next read finds.
        if ((short || e instanceof JournalsMoved) && read < REREADS) continue;
        if (isConflict(e)) return undefined;
        throw e;
      }
    }
  }

  // ---- the end (T-1997) ----

  /** Records `settled` over a standing payout journal. A payout that ended otherwise, or whose money is going back, is answered as it ended. */
  async settle(transfer: Transfer, now: Date, reason = 'rail settled'): Promise<Transfer> {
    let t: Transfer;
    try {
      t = await this.d.transfers.apply(transfer.id, 'settle', now, {
        reason,
        guard: async (tx, current) => {
          if (!standing((await payoutJournals(tx, current)).settle)) throw conflict('The payout journal does not stand');
        },
      });
    } catch (e) {
      t = await this.endedOr(e, transfer, now);
    }
    const payeeId = t.state === 'settled' ? await this.payeeIdOf(t.id) : undefined;
    if (payeeId) await this.d.db.query(`update ops.payee set first_settled_at = coalesce(first_settled_at, $2) where id = $1`, [payeeId, now]);
    return t;
  }

  /** Returns the payout's money (the payout journal, then the reserve, each reversed once) and fails it; tells the payer. One that ended before is answered as it ended. */
  fail(transfer: Transfer, code: FailureCode, now: Date, reason = 'rail failed'): Promise<Transfer> {
    return this.failWhen(() => true, transfer, code, now, reason);
  }

  /** Fails a payout that was not sent; one another run has sent meanwhile is answered as it is. */
  private async failUnsent(transfer: Transfer, code: FailureCode, now: Date, reason: string): Promise<Transfer> {
    try {
      return await this.failWhen(UNSENT, transfer, code, now, reason);
    } catch (e) {
      const t = (await this.d.transfers.get(transfer.id))!;
      if (isConflict(e) && (await this.journalIdOf(settleKey(t.idempotencyKey)))) return t;
      throw e;
    }
  }

  private async failWhen(mayEnd: MayEnd, transfer: Transfer, code: FailureCode, now: Date, reason: string): Promise<Transfer> {
    const t = await this.end(transfer, 'fail', now, { failureCode: code, reason, mayEnd });
    if (!t) return (await this.d.transfers.get(transfer.id))!;
    // The payout has ended and its money is back: a notice that fails does not turn that into an error.
    await this.tellFailed(t, now).catch(() => noticeNotSent(FAILED_TEMPLATE));
    return t;
  }

  /** Ends a cooling-off payout as cancelled, its reserve returned first. */
  private async endCancelled(transfer: Transfer, now: Date): Promise<Transfer> {
    return (await this.end(transfer, 'cancel', now, { reason: 'cancelled by the member during the cool-off', mayEnd: COOLING_OFF })) ?? (await this.d.transfers.get(transfer.id))!;
  }

  /**
   * The one place a payout ends unpaid: it reverses what stands (the payout journal, then the reserve), then records the state, each step under the
   * payout's row lock, where `mayEnd` and the journals are read again. A journal posted after the first look sends it back to reverse that one too.
   * Undefined when the payout had already ended: then nothing is changed. A run that stops in between leaves a reversal, which `finishReturned` finishes.
   * The transaction that records a failure owes the payer its notice (`FAILED_KIND`). `refused`: the rail did not take it, so it reads as failed, not as returned.
   * Nothing goes back to a closed account (T-1925): then nothing is posted or recorded, the payout is kept for staff and the answer is undefined.
   */
  private async end(transfer: Transfer, event: 'fail' | 'cancel', now: Date, o: { mayEnd?: MayEnd; failureCode?: FailureCode; reason: string; refused?: boolean }): Promise<Transfer | undefined> {
    const key = transfer.idempotencyKey;
    const check = (state: TransferState | 'missing', posted: PayoutJournals): void => {
      if (state === 'missing' || TERMINAL_STATES.has(state) || (o.mayEnd && !o.mayEnd(state, posted))) throw conflict(`Cannot ${event} a payout that is ${posted.settle ? 'sent' : state}`);
    };
    const reverse = (journal: PayoutJournal, step: 'settle' | 'reserve', reversalKey: string) =>
      this.d.ledger.reverse(journal.id, reversalKey, {
        guard: async (tx) => {
          // The user row first, as the closure takes it. An institution has none.
          const payer = await tx.query<{ status: string }>('select status::text as status from identity.user_account where party_id = $1 for share', [transfer.fromPartyId]);
          const { state, posted } = await lockedPayout(tx, transfer);
          check(state, posted);
          // After the check, so a payout that has ended is answered as it ended.
          if (payer.rows[0]?.status === 'closed') throw new PayerClosed();
          // Another run reversed it, or the payout was sent from this reserve meanwhile.
          if (!standing(posted[step]) || (step === 'reserve' && standing(posted.settle))) throw new JournalsMoved();
        },
      });
    for (let read = 1; ; read += 1) {
      try {
        const posted = await payoutJournals(this.d.db, transfer);
        let reversalJournalId = posted.settle?.reversalId ?? undefined;
        if (standing(posted.settle)) reversalJournalId = (await reverse(posted.settle, 'settle', `${settleKey(key)}:reversal`)).id;
        if (standing(posted.reserve)) await reverse(posted.reserve, 'reserve', unreserveKey(key));
        return await this.d.transfers.apply(transfer.id, event, now, {
          reason: o.reason,
          ...(o.failureCode ? { failureCode: o.failureCode } : {}),
          ...(reversalJournalId && !o.refused ? { reversalJournalId } : {}),
          guard: async (tx, current) => {
            const now2 = await payoutJournals(tx, current);
            // No step but a posting could have made `mayEnd` false: a journal that stands sends it back to the check above, any other state is refused by the machine.
            if (standing(now2.settle) || standing(now2.reserve)) throw new JournalsMoved();
            if (event === 'fail') await putMarker(tx, { kind: FAILED_KIND, subjectId: current.id, value: NOTICE_DUE });
          },
        });
      } catch (e) {
        if (e instanceof JournalsMoved && read < REREADS) continue;
        if (e instanceof PayerClosed) {
          await this.keepForClosedPayer(transfer, now);
          return undefined;
        }
        if (isConflict(e) && this.d.transfers.isTerminal((await this.d.transfers.get(transfer.id))!)) return undefined;
        throw e;
      }
    }
  }

  /** The case first, then the hold mark, with no notice: there is nobody to tell (T-1925). A run that stops between is run again by its caller. */
  private async keepForClosedPayer(transfer: Transfer, now: Date): Promise<void> {
    if ((await this.openHeldCase(transfer, 'account_closed', now)) === 'none') return;
    await putMarker(this.d.db, { kind: HELD_KIND, subjectId: transfer.id, value: 'held' });
  }

  async answer(transfer: Transfer, a: RailAnswer, now: Date): Promise<Transfer> {
    const t = a.status === 'settled' ? await this.settle(transfer, now) : await this.fail(transfer, railFailure(a.failureReason), now);
    // The end recorded first stands; the other answer is for a person, once for each payout and status.
    if ((t.state === 'settled') !== (a.status === 'settled')) {
      await this.keepDiffering(t, a.status, now, { ...(a.eventId ? { eventId: a.eventId } : {}), payout: { payoutId: a.payoutId, status: a.status, amount: toWire(t.amount) }, transferId: t.id });
    }
    return t;
  }

  /**
   * An answer of the bank that differs from how the payout ended. After a hand-made end the payout's own case is opened again, with that end
   * and the bank's answer (T-2163); after any other it is an unmatched message.
   */
  private async keepDiffering(t: Transfer, status: 'settled' | 'failed', now: Date, about: StaffNote): Promise<void> {
    const hand = (await this.d.db.query<{ id: string; outcome: string }>(
      `select id::text as id, payload->>'outcome' as outcome from ops.approval_request where kind = $1 and status = 'approved' and payload->>'transferId' = $2`,
      [PAYOUT_END_KIND, t.id],
    )).rows[0];
    if (!hand) return this.keepForStaff(status === 'settled' ? 'paid_after_ended' : 'failed_after_settled', now, about);
    await openCase(this.d.db, {
      kind: HELD_CASE,
      dedupeKey: `${HELD_CASE}:${t.id}:bank_${status}`,
      severity: 'high',
      payload: { reason: 'answer_differs' satisfies HeldReason, transferId: t.id, amount: toWire(t.amount), provider: this.d.provider, byHand: { outcome: hand.outcome, approvalId: hand.id }, bank: { status, ...(about.payout ? { payoutId: about.payout.payoutId } : {}), ...(about.eventId ? { eventId: about.eventId } : {}), ...(about.code ? { code: about.code } : {}) }, runbook: 'RUN-01', summary: 'The bank\'s answer differs from how finance ended this payout' },
      now,
    });
  }

  // ---- the end by hand (T-2163) ----

  /**
   * The locks of a hand-made end, first on the caller's transaction and in the order above: the wallet lock of the reserve when the payout
   * journal is still to be posted from it, the payer's user row, the payout's row.
   */
  async lockForEndByHand(tx: SqlClient, payout: Transfer): Promise<void> {
    const posted = await payoutJournals(tx, payout);
    if (!posted.settle && posted.reserve) {
      const on = this.on(tx);
      const reserve = (await on.sourceOf(payout))?.kind === 'institution'
        ? await on.d.accounts.institutionPayoutReserveAccount(payout.fromPartyId!, 'ILS')
        : await on.d.accounts.memberAccount(payout.fromPartyId!, 'pending', 'ILS');
      await tx.query(`select pg_advisory_xact_lock(hashtextextended($1, 0))`, [`wallet:${reserve}`]);
    }
    await tx.query('select status from identity.user_account where party_id = $1 for share', [payout.fromPartyId]);
    await tx.query('select state from ops.transfer where id = $1 for update', [payout.id]);
  }

  /**
   * A payout finance may end by hand, read under its row's lock: held for a person as unconfirmed, sent or past its cool-off, with no end
   * recorded and none begun. `not_paid` gives money back, so it also needs an account that is not closed (T-1925).
   */
  async requireEndByHand(tx: SqlClient, payout: Transfer, outcome: 'paid' | 'not_paid'): Promise<Transfer> {
    const { state, posted } = await lockedPayout(tx, payout);
    if (state !== 'submitted' && state !== 'pending') throw conflict('This payout is not waiting for its outcome');
    if ((await getMarker(tx, HELD_KIND, payout.id)) === undefined) throw conflict('Only a payout held as unconfirmed is ended here');
    if (posted.settle?.reversed || posted.reserve?.reversed) throw conflict('The money of this payout is going back already');
    if (outcome === 'not_paid' && (await tx.query(`select 1 from identity.user_account where party_id = $1 and status = 'closed'`, [payout.fromPartyId])).rows.length > 0) {
      throw conflict('The account that paid is closed');
    }
    return (await this.d.transfers.get(payout.id, tx))!;
  }

  /**
   * Writes a hand-made end on the caller's transaction, over the journals and guards of any end. `paid`: the payout journal stands under its
   * own key, posted now when it is not there, and the payout is settled; on any other result it throws, and nothing of the end is kept.
   * `not_paid`: what was posted is reversed and the payout fails; the notice of the failure is the caller's to give once it has committed
   * (`tellFailed`).
   */
  async endByHand(tx: SqlClient, payout: Transfer, outcome: 'paid' | 'not_paid', now: Date): Promise<void> {
    let t = await this.requireEndByHand(tx, payout, outcome);
    const on = this.on(tx);
    if (outcome === 'paid' && !(await payoutJournals(tx, t)).settle) await on.postPayout(t, await on.inputFor(t), now);
    t = await on.recordSent(t, now, 'finance confirmed it at the bank');
    if (outcome === 'paid') {
      if ((await on.settle(t, now, 'paid: confirmed by finance at the bank')).state !== 'settled') throw conflict('This payout cannot be recorded as paid');
    } else if (!(await on.end(t, 'fail', now, { failureCode: NOT_PAID_CODE, reason: 'not paid: confirmed by finance at the bank', refused: true }))) {
      throw conflict('This payout has ended or cannot be returned');
    }
  }

  /** This service with every read and write on the caller's transaction. */
  private on(tx: SqlClient): PayoutService {
    const db: Database = { query: tx.query, transaction: async (fn) => fn(tx) };
    const ledger = new PostgresLedger(db);
    return new PayoutService({ ...this.d, db, ledger, accounts: new AccountService(db, ledger), transfers: new TransferService(db, this.d.transfers.market) });
  }

  // ---- webhooks ----

  webhookVerifier(): WebhookVerifier {
    return {
      verify: async (headers, rawBody) => {
        let body: unknown;
        try {
          body = JSON.parse(rawBody);
        } catch {
          return { ok: false, eventId: '', payload: { raw: rawBody.slice(0, 2_000) }, reason: 'malformed json' };
        }
        const eventId = typeof (body as { eventId?: unknown })?.eventId === 'string' ? (body as { eventId: string }).eventId : '';
        try {
          const { eventId: id, payout, idempotencyKey } = await this.d.port.parseWebhook(headers, rawBody);
          return { ok: true, eventId: id, payload: { eventId: id, ...(idempotencyKey ? { idempotencyKey } : {}), payout: { ...payout, payee: { last4: payout.payee.iban.slice(-4) }, amount: toWire(payout.amount) } } };
        } catch (e) {
          if (e instanceof PayoutError && e.code === 'BAD_SIGNATURE') return { ok: false, eventId, payload: body, reason: 'bad signature' };
          if (e instanceof PayoutError && e.code === 'UNKNOWN_PAYOUT') return { ok: true, eventId, payload: { eventId, ignored: 'unknown payout' } };
          throw e;
        }
      },
    };
  }

  /**
   * settled or failed, once; processing is noted and nothing else changes. A message no recorded reference answers is matched by our own
   * key when it carries one, else kept for staff in a case (T-1907): it is never dropped.
   */
  async applyWebhook(event: InboundEvent, now: Date): Promise<Transfer | undefined> {
    const p = event.payload as { ignored?: string; idempotencyKey?: string; payout?: { payoutId: string; status: VendorPayout['status']; failureReason?: string; amount: { minor: string; currency: string } } } | undefined;
    if (p?.ignored !== undefined) await this.keepForStaff('unknown_to_provider', now, { eventId: event.eventId });
    if (!p?.payout) return undefined;
    const found = (await this.byVendorPayout(p.payout.payoutId)) ?? (p.idempotencyKey ? await this.sentUnrecorded(p.idempotencyKey) : undefined);
    if (!found) {
      await this.keepForStaff('no_reference', now, { eventId: event.eventId, payout: p.payout });
      return undefined;
    }
    if (fromWire(p.payout.amount).minor !== found.amount.minor) throw new DomainError('VALIDATION_FAILED', 'Webhook amount differs from the payout');
    let transfer = (this.d.transfers.isTerminal(found) ? found : await this.finishReturned(found, now)) ?? found;
    if (!this.d.transfers.isTerminal(transfer)) {
      if (!(await this.atRail(transfer))) await linkRef(this.d.db, { entityType: 'transfer', entityId: transfer.id, provider: this.d.provider, externalId: p.payout.payoutId });
      // The run that sent it may have stopped, or not be there yet, before it recorded it as sent: a payout not yet submitted cannot settle.
      transfer = await this.recordSent(transfer, now, 'matched by the rail\'s webhook');
    }
    const { payoutId, status, failureReason } = p.payout;
    if (status !== 'settled' && status !== 'failed') return transfer;
    return this.answer(transfer, { payoutId, status, ...(failureReason ? { failureReason } : {}), eventId: event.eventId }, now);
  }

  /** The payout under our key that was sent (its journal is posted) and has no rail reference yet. */
  private async sentUnrecorded(key: string): Promise<Transfer | undefined> {
    const t = await this.d.transfers.byKey(key);
    if (!t || t.kind !== 'payout' || (await this.atRail(t)) || (await this.journalIdOf(settleKey(key))) === undefined) return undefined;
    return t;
  }

  private async keepForStaff(reason: 'no_reference' | 'unknown_to_provider' | 'paid_after_ended' | 'failed_after_settled', now: Date, about: StaffNote): Promise<void> {
    const { eventId, payout, transferId, amount, code } = about;
    await openCase(this.d.db, {
      kind: UNMATCHED_CASE,
      // One case for each payout and status however often the rail repeats it, in a message or in its answer to our call.
      dedupeKey: `${UNMATCHED_CASE}:${PAYOUT_PROVIDER}:${payout ? `${payout.payoutId}:${payout.status}` : (eventId ?? transferId)}`,
      severity: 'high',
      payload: { provider: this.d.provider, ...(eventId ? { eventId } : {}), reason, ...(payout ? { payoutId: payout.payoutId, status: payout.status, amount: payout.amount } : {}), ...(transferId ? { transferId } : {}), ...(amount ? { amount } : {}), ...(code ? { code } : {}), runbook: 'RUN-01', summary: `A payout status message for a person to check (${reason.replace(/_/g, ' ')})` },
      now,
    });
  }

  async keptOutcome(transfer: Transfer, payoutId: string): Promise<{ status: 'settled' | 'failed'; failureReason?: string } | undefined> {
    const r = await this.d.db.query<{ status: 'settled' | 'failed'; reason: string | null; minor: string }>(
      `select payload->'payout'->>'status' as status, payload->'payout'->>'failureReason' as reason, payload->'payout'->'amount'->>'minor' as minor
         from ops.inbound_event
        where provider = $1 and signature_ok and payload->'payout'->>'payoutId' = $2 and payload->'payout'->>'status' in ('settled', 'failed')
        order by received_at desc limit 1`,
      [PAYOUT_PROVIDER, payoutId],
    );
    const row = r.rows[0];
    if (!row || BigInt(row.minor) !== transfer.amount.minor) return undefined;
    return { status: row.status, ...(row.reason ? { failureReason: row.reason } : {}) };
  }

  // ---- institution payouts (T-0527) ----

  /**
   * The second finance member's decision on an institution payout waiting for one. Approve resumes the
   * workflow at once (journal, then the rail); reject fails the transfer with REJECTED before anything
   * moved. The requester cannot decide their own payout (one decision per person); the same person
   * approving again is a no-op that answers the payout as it stands. `check` runs inside the decision's transaction, after the request
   * row is locked (the approval service's hook; its expiry write stays its own), and what it throws records no decision. An approval
   * needs payouts on, as a new request does (T-2026); a rejection does not.
   */
  async decide(transferId: string, institutionId: string, by: { partyId: string; role: 'finance' | 'org_admin' }, decision: 'approve' | 'reject', now: Date, reason?: string, check?: (tx: SqlClient) => Promise<void>): Promise<Transfer> {
    if (decision === 'approve') await this.requireOn();
    const t = /^[0-9a-f-]{36}$/i.test(transferId) ? await this.d.transfers.get(transferId) : undefined;
    // Another institution's payout, or a member's, is not found: its existence is not this caller's to confirm.
    if (!t || t.kind !== 'payout' || t.fromPartyId !== institutionId) throw new DomainError('NOT_FOUND', 'Payout not found');
    // Its approval exists from the start (T-0628), but nobody decides while it cools off.
    if (t.state === 'pending_hold') throw new DomainError('IDEMPOTENCY_CONFLICT', 'This payout is still cooling off');
    const req = await this.d.approvals.find('payout', t.id);
    if (!req) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This payout is not waiting for an approval');
    const mine = await this.d.db.query<{ decision: string }>('select decision from ops.approval_decision where request_id = $1 and decided_by = $2', [req.id, by.partyId]);
    if (mine.rows[0] && mine.rows[0].decision === decision && by.partyId !== req.requestedBy) return t;
    if (req.status !== 'awaiting_second_approval') throw new DomainError('IDEMPOTENCY_CONFLICT', `This payout is already ${req.status === 'approved' ? 'approved' : req.status}`);
    const after = await this.d.approvals.decide(req.id, by, decision, now, { expectedKind: 'payout', ...(reason !== undefined ? { reason } : {}), ...(check ? { check: (_request, tx) => check(tx) } : {}) });
    if (decision === 'reject') return this.failUnsent(t, REJECTED, now, 'rejected by a second finance member');
    if (after.status !== 'approved') return t;
    return (await runPayout(this, await this.inputFor(t), t.idempotencyKey, now)).transfer;
  }

  /**
   * POST /payouts/{id}/cancel (T-0556): a member ends their own payout while it still cools off. The reserve goes back first and the
   * state follows (T-1997), both under the transfer's row lock and only from `pending_hold`: neither happens once the release has moved the
   * payout on, and once the reserve is back the payout is neither released nor sent. A run that stops between the two leaves a payout the
   * sweep, or the member's repeat, records as cancelled. Another member's payout and an institution's are not found.
   */
  async cancel(transferId: string, partyId: string, now: Date): Promise<PayoutView> {
    const t = /^[0-9a-f-]{36}$/i.test(transferId) ? await this.d.transfers.get(transferId) : undefined;
    if (!t || t.kind !== 'payout' || t.fromPartyId !== partyId || (await this.sourceOf(t))?.kind !== 'member') throw new DomainError('NOT_FOUND', 'Payout not found');
    if (t.state === 'cancelled') {
      // Nothing is posted for an ended payout, so a reserve that stands here is returned as it is.
      const { reserve } = await payoutJournals(this.d.db, t);
      if (standing(reserve)) await this.d.ledger.reverse(reserve.id, unreserveKey(t.idempotencyKey));
      return this.view(t);
    }
    const past = 'This payout is no longer cooling off and cannot be cancelled';
    if (t.state !== 'pending_hold') throw conflict(past);
    const cancelled = await this.endCancelled(t, now);
    if (cancelled.state !== 'cancelled') throw conflict(past);
    // A request left open (the approval is asked for after the cool-off, so normally none) ends with the payout.
    const req = await this.d.approvals.find('payout', t.id);
    if (req) await this.d.approvals.expire(req.id, now);
    return this.view(cancelled);
  }

  /** The institution's payouts, newest first, a page at a time, with the approvals so far and its available balance. */
  async listForInstitution(institutionId: string, viewer: string, cursor: { at: string; id: string } | undefined, limit: number): Promise<{ items: InstitutionPayoutRow[]; next?: { at: string; id: string }; available: Money }> {
    return this.institutionRows(institutionId, viewer, cursor, limit);
  }

  /** One of the institution's payouts; another institution's (or a member's) is not found. */
  async institutionPayout(institutionId: string, id: string, viewer: string): Promise<InstitutionPayoutRow> {
    const r = /^[0-9a-f-]{36}$/i.test(id) ? await this.institutionRows(institutionId, viewer, undefined, 1, id) : { items: [] };
    if (!r.items[0]) throw new DomainError('NOT_FOUND', 'Payout not found');
    return r.items[0];
  }

  private async institutionRows(institutionId: string, viewer: string, cursor: { at: string; id: string } | undefined, limit: number, only?: string): Promise<{ items: InstitutionPayoutRow[]; next?: { at: string; id: string }; available: Money }> {
    const { rows, next } = await this.payoutRows(institutionId, cursor, limit, only);
    const items: InstitutionPayoutRow[] = [];
    for (const x of rows) {
      const t = (await this.d.transfers.get(x.id))!;
      items.push({ view: await this.view(t), transfer: t, payee: { name: x.name ?? '', ibanLast4: x.iban_last4 ?? '' }, requestedBy: x.requested_by ?? undefined, approvers: x.approvers ?? [], required: x.required ?? 0, requestedByViewer: x.requested_by === viewer });
    }
    return { items, ...(next ? { next } : {}), available: await this.d.accounts.institutionBalance(institutionId, 'ILS') };
  }

  // ---- a member's own payouts (T-1774) ----

  /** The member's payouts, newest first, a page at a time. The caller asks `requireOn` first, before it reads the cursor. */
  async listForMember(partyId: string, cursor: { at: string; id: string } | undefined, limit: number): Promise<{ items: MemberPayoutView[]; next?: { at: string; id: string } }> {
    return this.memberRows(partyId, cursor, limit);
  }

  /** One of the member's payouts; anyone else's (another member's, an institution's), an unknown or a badly formed id is not found. */
  async memberPayout(partyId: string, id: string): Promise<MemberPayoutView> {
    await this.requireOn();
    const r = UUID.test(id) ? await this.memberRows(partyId, undefined, 1, id) : { items: [] };
    if (!r.items[0]) throw new DomainError('NOT_FOUND', 'Payout not found');
    return r.items[0];
  }

  private async memberRows(partyId: string, cursor: { at: string; id: string } | undefined, limit: number, only?: string): Promise<{ items: MemberPayoutView[]; next?: { at: string; id: string } }> {
    const { rows, next } = await this.payoutRows(partyId, cursor, limit, only);
    const items: MemberPayoutView[] = [];
    for (const x of rows) {
      const t = (await this.d.transfers.get(x.id))!;
      items.push({
        ...(await this.view(t)),
        payee: { name: x.name ?? '', ibanLast4: x.iban_last4 ?? '' },
        reference: t.note ?? '',
        createdAt: t.createdAt,
        ...(t.failureCode ? { failureCode: t.failureCode } : {}),
        // The one state `cancel` moves a payout out of.
        ...(t.state === 'pending_hold' ? { cancellable: true as const } : {}),
      });
    }
    return { items, ...(next ? { next } : {}) };
  }

  /** The payouts paid from one party, newest first by `(created_at, id)`, each with its payee and approval columns. */
  private async payoutRows(fromPartyId: string, cursor: { at: string; id: string } | undefined, limit: number, only?: string) {
    const r = await this.d.db.query<{ id: string; created_at: string | Date; requested_by: string | null; required: number | null; approvers: string[] | null; name: string | null; iban_last4: string | null }>(
      `select t.id, t.created_at, a.requested_by, a.required,
              (select array_agg(dd.decided_by order by dd.at) from ops.approval_decision dd where dd.request_id = a.id and dd.decision = 'approve') as approvers,
              p.name, p.iban_last4
         from ops.transfer t
         left join ops.approval_request a on a.kind = 'payout' and a.subject = t.id::text
         left join ops.workflow_marker x on x.kind = '${PAYEE_KIND}' and x.subject_id = t.id and x.seq = 0
         left join ops.external_ref o on x.subject_id is null and o.entity_type = 'payee' and o.provider = 'payee' and o.entity_id = t.id
         left join ops.payee p on p.id::text = coalesce(x.value, split_part(o.external_id, ':', 1))
        where t.kind = 'payout' and t.from_party_id = $1
          and ($2::timestamptz is null or (t.created_at, t.id) < ($2::timestamptz, $3::uuid))
          and ($5::uuid is null or t.id = $5::uuid)
        order by t.created_at desc, t.id desc limit $4`,
      [fromPartyId, cursor?.at ?? null, cursor?.id ?? null, limit + 1, only ?? null],
    );
    const rows = r.rows.slice(0, limit);
    const last = rows.at(-1);
    return { rows, ...(r.rows.length > limit && last ? { next: { at: new Date(last.created_at).toISOString(), id: last.id } } : {}) };
  }

  // ---- lookups and views ----

  async view(t: Transfer): Promise<PayoutView> {
    const held = (t.state === 'submitted' || t.state === 'pending') && (await this.isHeld(t));
    let state: PayoutState;
    switch (t.state) {
      case 'pending_hold':
        state = 'cooling_off';
        break;
      case 'created':
        state = 'awaiting_second_approval';
        break;
      case 'pending':
        state = t.journalId || held ? 'processing' : 'awaiting_second_approval';
        break;
      case 'submitted':
        state = 'processing';
        break;
      case 'settled':
        state = 'settled';
        break;
      case 'cancelled':
        state = 'cancelled';
        break;
      case 'failed':
        state = t.failureCode === REJECTED ? 'rejected' : t.reversalJournalId ? 'reversed' : 'failed';
        break;
      default:
        state = 'failed';
    }
    // Being checked: held, not ended, and the rail has not since named it.
    const beingChecked = held && !(await this.atRail(t));
    return { id: t.id, state, amount: toWire(t.amount), ...(t.state === 'pending_hold' && t.holdReleasesAt ? { scheduledFor: t.holdReleasesAt } : {}), ...(beingChecked ? { beingChecked: true as const } : {}) };
  }

  /** Rebuilds the workflow input for a rerun (the worker's sweep, a replay with the same key). */
  async inputFor(t: Transfer): Promise<PayoutInput> {
    const payeeId = await this.payeeIdOf(t.id);
    const row = payeeId ? (await this.d.db.query<PayeeRow>('select id, iban, iban_last4, name, bank_code, first_settled_at from ops.payee where id = $1', [payeeId])).rows[0] : undefined;
    if (!row) throw new DomainError('NOT_FOUND', 'Payee not found for this payout');
    const source = await this.sourceOf(t);
    if (!source) throw noRequester();
    return { partyId: t.fromPartyId!, source, payeeId: row.id, payee: { iban: row.iban, name: row.name }, amount: money(t.amount.minor, 'ILS'), reference: t.note ?? '' };
  }

  /**
   * An institution's payout is the one whose from party is an institution. Its requester is the one recorded with its transfer (T-2026), else, for a
   * payout from before that record, the approval request's. Undefined when neither names one.
   */
  private async sourceOf(t: Transfer): Promise<PayoutSource | undefined> {
    const r = await this.d.db.query<{ recorded: string | null; requested_by: string | null }>(
      `select (select m.value from ops.workflow_marker m where m.kind = '${REQUESTER_KIND}' and m.subject_id = $3::uuid and m.seq = 0) as recorded,
              (select a.requested_by from ops.approval_request a where a.kind = 'payout' and a.subject = $2) as requested_by
         from org.institution i where i.id = $1`,
      [t.fromPartyId, t.id, t.id],
    );
    const row = r.rows[0];
    if (!row) return { kind: 'member' };
    if (row.recorded) {
      const [role, partyId] = row.recorded.split(' ');
      return { kind: 'institution', requestedBy: partyId!, requesterRole: role as 'finance' | 'org_admin' };
    }
    return row.requested_by ? { kind: 'institution', requestedBy: row.requested_by, requesterRole: 'finance' } : undefined;
  }

  /**
   * Payouts whose wait is over (a cooling-off that ended, an approval that landed), those whose money went back and are still to be ended, and those
   * whose run stopped (T-2005): the last only once the row has not changed for five minutes, so a request still running is left alone. An institution's
   * with no approval request yet is among them, as is one whose requester's own approval is still to be written. Least recently tried first, then oldest.
   */
  async resumable(now: Date, limit = 100): Promise<Transfer[]> {
    const r = await this.d.db.query<{ id: string }>(
      `select t.id from ops.transfer t
         left join ops.load_check lc on lc.transfer_id = t.id
         left join ops.approval_request a on a.kind = 'payout' and a.subject = t.id::text
         left join org.institution i on i.id = t.from_party_id
        where t.kind = 'payout' and t.market = $3 and ((
          t.state in ('created', 'submitted', 'pending', 'pending_hold')
          -- Held, its payer's account closed and a journal still standing: no ending may reverse it (T-1925).
          and not (exists (select 1 from ops.workflow_marker h where h.kind = '${HELD_KIND}' and h.subject_id = t.id and h.seq = 0)
            and exists (select 1 from identity.user_account u where u.party_id = t.from_party_id and u.status = 'closed')
            and exists (select 1 from ledger.journal j where j.idempotency_key in (t.idempotency_key || ':settle', t.idempotency_key || ':reserve')
              and not exists (select 1 from ledger.journal r where r.reverses_id = j.id)))
          and (exists (select 1 from ledger.journal j where j.idempotency_key in (t.idempotency_key || ':settle:reversal', t.idempotency_key || ':unreserve'))
            or exists (select 1 from ops.workflow_marker r where r.kind = '${ATTEMPT_KIND}' and r.subject_id = t.id and r.value = '${REFUSED}'))
        ) or ((
          (t.state = 'pending_hold' and t.hold_releases_at <= $1)
          or (t.state = 'pending_hold' and t.hold_releases_at > $1
              and not exists (select 1 from ledger.journal j where j.idempotency_key = t.idempotency_key || ':reserve'))
          or (t.state in ('created', 'pending') and t.journal_id is null and a.status = 'approved' and (t.state = 'pending' or i.id is not null or t.updated_at <= $4))
          or (t.state in ('created', 'pending') and t.journal_id is null and (a.id is null or (i.id is null and a.status = 'pending')) and t.updated_at <= $4)
          or (t.state = 'created' and i.id is not null and a.status = 'pending' and t.updated_at <= $4
              and not exists (select 1 from ops.approval_decision d where d.request_id = a.id))
          or (t.state = 'submitted' and t.journal_id is null and t.updated_at <= $4
              -- One that waits for its second person, with its money set aside, is left to that person.
              and (a.status is distinct from 'awaiting_second_approval' or a.expires_at <= $1
                or not exists (select 1 from ledger.journal j where j.idempotency_key = t.idempotency_key || ':reserve')))
          or (t.state = 'submitted' and t.journal_id is not null and t.updated_at <= $4
              and not exists (select 1 from ops.external_ref x where x.entity_type = 'transfer' and x.entity_id = t.id))
          or (t.state in ('created', 'pending') and t.journal_id is null
              and (a.status in ('rejected', 'expired') or (a.status in ('pending', 'awaiting_second_approval') and a.expires_at <= $1)))
       ) and not exists (select 1 from ops.workflow_marker h where h.kind = '${HELD_KIND}' and h.subject_id = t.id and h.seq = 0)
         )) order by lc.last_asked_at asc nulls first, t.created_at limit $2`,
      [now, limit, this.d.transfers.market, new Date(now.getTime() - RETRY_AFTER_MS)],
    );
    return this.d.transfers.getMany(r.rows.map((row) => row.id));
  }

  /**
   * One payout's turn in the worker's sweep (T-2005): what stopped goes on, or ends. It is marked as tried first, so one that fails goes behind the others.
   * One that still fails with an error a day after its last step goes to a person, and is tried again all the same. Without `askRail` only what needs no
   * rail is done, and it is not marked, so that the next sweep takes it first.
   */
  async resume(listed: Transfer, now: Date, askRail = true): Promise<PayoutRun> {
    if (askRail) await markTried(this.d.db, listed.id, now);
    try {
      return await this.goOn(listed, now, askRail);
    } catch (e) {
      // The error is the answer, also when the case could not be written: the next run tries both again.
      await this.openHeldCase(listed, 'stopped', now, { error: e, after: STOPPED_AFTER_MS }).catch(() => 'none');
      throw e;
    }
  }

  private async goOn(listed: Transfer, now: Date, askRail: boolean): Promise<PayoutRun> {
    const workflowId = listed.idempotencyKey;
    const t = (await this.d.transfers.get(listed.id))!;
    if (this.d.transfers.isTerminal(t)) return { workflowId, transfer: t, replayed: true };
    const posted = await payoutJournals(this.d.db, t);
    const source = await this.sourceOf(t);
    // Nothing was set aside for a member's, for an institution's that has no approval yet, or for an approved one that a check keeps from being sent:
    // it goes on for a day while its payee is known, and else ends, unless another run has reserved or sent it. One with no requester never goes on,
    // so it ends after that day from a cool-off too.
    if (!posted.settle && !posted.reserve && (t.state !== 'pending_hold' || !source)) {
      const req = source?.kind === 'institution' ? await this.d.approvals.find('payout', t.id) : undefined;
      const stays = req?.approvals && !(req.status === 'approved' && (await this.blocked(t, now)));
      if (!stays && (now.getTime() - Date.parse(t.createdAt) >= GOES_ON_WITHIN_MS || (await this.payeeIdOf(t.id)) === undefined)) {
        const ended = (await this.expireIfDue(t, now)) ?? (await this.unfunded(t, now, 'PAYOUT_FAILED', 'stopped before any money was set aside'));
        return { workflowId, transfer: ended ?? (await this.d.transfers.get(t.id))!, replayed: true };
      }
    }
    // An ending that is due comes first: a run would ask for an approval that has run out once more.
    const ended = (await this.finishReturned(t, now)) ?? (posted.settle ? undefined : await this.expireIfDue(t, now));
    if (ended) return { workflowId, transfer: ended, replayed: true };
    // No requester is recorded: it waits for the day's end above, and with its money set aside a person looks at it.
    if (!source) {
      await this.openHeldCase(t, 'not_allowed', now, { check: 'no_requester' });
      return { workflowId, transfer: t, waiting: 'not_allowed', replayed: true };
    }
    if (askRail && ((await this.asked(t)) || (await this.d.flags.isOn(PAYOUT_FLAG)))) {
      const run = await runPayout(this, await this.inputFor(t), workflowId, now).catch(async (e: unknown): Promise<PayoutRun> => {
        // Refused at the requester's approval (T-2166): ended there, or, with its money set aside, waiting as one that may not be sent.
        if (!(e instanceof RequestRefused)) throw e;
        const left = (await this.d.transfers.get(t.id))!;
        return { workflowId, transfer: left, ...(this.d.transfers.isTerminal(left) ? {} : { waiting: 'not_allowed' as const, blocked: e.blocked }), replayed: true };
      });
      // No money moves by the case (T-2026).
      if (run.blocked) await this.openHeldCase(run.transfer, 'not_allowed', now, { check: run.blocked });
      return run;
    }
    // The rail is down, or payouts are off and this one was not sent: it waits where it stands, and a reserve that is due is posted.
    const gone = t.state === 'pending_hold' ? await this.reserve(t, await this.inputFor(t), now) : undefined;
    return { workflowId, transfer: gone ?? t, ...(gone ? {} : { waiting: askRail ? ('switched_off' as const) : ('rail_down' as const) }), replayed: true };
  }

  private async payeeIdOf(transferId: string): Promise<string | undefined> {
    const marked = await getMarker(this.d.db, PAYEE_KIND, transferId);
    if (marked !== undefined) return marked;
    return (await refOf(this.d.db, 'payee', transferId, 'payee'))?.split(':')[0];
  }

  private async byVendorPayout(payoutId: string): Promise<Transfer | undefined> {
    const id = await entityOf(this.d.db, 'transfer', this.d.provider, payoutId);
    return id !== undefined ? this.d.transfers.get(id) : undefined;
  }

  /** A push to each of the payer's devices, at any hour; the gate finds them and puts each one's id in the key. `reason` is passed on as a code only: the rail can answer in its own words. */
  private async tellPayer(t: Transfer, template: string, step: 'checking' | 'failed', now: Date, reason?: string): Promise<void> {
    // An institution has no devices; its finance staff see the payout in the console's payout list (I09).
    if ((await this.sourceOf(t))?.kind !== 'member') return;
    const code = reason === undefined || REASON_CODE.test(reason) ? reason : 'PAYOUT_FAILED';
    await this.d.noticeGate.send(t.fromPartyId!, { channel: 'push', template, data: { ...(code ? { reason: code } : {}), transferId: t.id }, amount: t.amount, category: 'money' }, noticeKey(t, t.idempotencyKey, step), now);
  }
}

const noRequester = () => new DomainError('IDEMPOTENCY_CONFLICT', 'No requester is recorded for this payout');
const keyTaken = () => new DomainError('IDEMPOTENCY_CONFLICT', 'This Idempotency-Key already names another operation');

function mapPayoutError(e: unknown): Error {
  const said = (rail: RailSaid, error: DomainError): Error => Object.assign(error, { rail });
  if (e instanceof PayoutError) {
    if (e.code === 'PROVIDER_UNAVAILABLE') return said('unavailable', new DomainError('PROVIDER_UNAVAILABLE', 'Payouts are temporarily unavailable; try again with the same key'));
    if (e.code === 'INVALID_PAYEE') return said('answered', new DomainError('VALIDATION_FAILED', 'The bank did not recognise this payee', { problems: payeeProblems(e.message.split(',')) }));
    if (e.code === 'VALIDATION_FAILED') return said('answered', new DomainError('VALIDATION_FAILED', 'The bank did not accept this payout'));
    // A code with no answer of its own: our words, so the provider's reach no log.
    return new PayoutError(e.code, `The payout provider answered ${e.code}`);
  }
  return e as Error;
}
