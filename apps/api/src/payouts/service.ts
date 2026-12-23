// Payouts (T-0510, REQ-PO-001/002): ILS to a validated payee through the PayoutPort. Every payout is a
// transfer of kind 'payout' driven by the PayoutWorkflow, whose id is the member's Idempotency-Key. The
// rules sit in front of the money: a new payee over ₪2,000 cools off 24 hours (the transfer waits in
// pending_hold with the release time and nothing has moved); amounts over the two-person threshold wait
// for a finance approver (ops.approval_request, kind payout, subject the transfer id). Only then does
// the journal post, wallet → partner_settlement under `{key}:settle`, and the vendor pull carry the same
// key. A failed webhook reverses that journal once and tells the payer by push (SEQ-09).
//
// `runPayout` is the deterministic body over `PayoutActivities`, so the scheduler (ADR-002) runs it
// and tests drive it without a vendor; `PayoutService` is both the activities and the HTTP-facing entry.
import { DomainError, fromWire, money, toWire, type Money } from '@zuz/domain';
import { PayoutError, type NotifyPort, type Payout as VendorPayout, type PayoutPort } from '@zuz/ports';
import { uuidv7 } from '@zuz/domain';
import type { ApprovalService } from '../approvals/service.ts';
import { approversRequired, SECOND_APPROVER_THRESHOLD_ILS_MINOR } from '../approvals/service.ts';
import type { IdentityRepository } from '../auth/repository.ts';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { Database, SqlClient } from '../db.ts';
import { openCase } from '../ops/cases.ts';
import { entityOf, linkRef, refOf } from '../ops/external-ref.ts';
import { getMarker, putMarker } from '../ops/workflow-marker.ts';
import type { AccountService } from '../ledger/accounts.ts';
import type { PostgresLedger } from '../ledger/post.ts';
import type { Transfer, TransferService } from '../transfers/service.ts';
import { settleKey } from '../transfers/journal-keys.ts';
import type { InboundEvent } from '../webhooks/store.ts';
import type { WebhookVerifier } from '../webhooks/verify.ts';
import { checkPayee, type PayeeCheck } from './iban.ts';
import type { KybGate } from '../institutions/kyb-gate.ts';
import type { PayoutAccounts } from '../institutions/payout-account.ts';
import { noticeAmount } from '../notify/amount.ts';
import { memberLanguage } from '../notify/language.ts';

export const PAYOUT_FLAG = 'payouts.nium';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** `ops.workflow_marker` kind linking a payout (the transfer) to its payee (T-0770; value = the payee id). Older payouts keep an `ops.external_ref` `payee` row (`{payeeId}:{transferId}`), still read as a fallback. */
const PAYEE_KIND = 'payout_payee';
export const PAYOUT_PROVIDER = 'payout';
export const PAYOUT_JOURNAL_KIND = 'payout';
export const COOL_OFF_MS = 24 * 60 * 60_000;
/** A first payout to a payee above this cools off (REQ-PO-002: ₪2,000). */
export const COOL_OFF_THRESHOLD_MINOR = 200_000n;
export const FAILED_TEMPLATE = 'money.payout_failed';
export const CHECKING_TEMPLATE = 'money.payout_checking';
/** `ops.workflow_marker` kind: this payout (the transfer) is held for a person (T-1907). Written once, last in the hold. */
const HELD_KIND = 'payout_unconfirmed';
export const HELD_CASE = 'payout_outcome_unknown';
/**
 * `ops.workflow_marker` kind: one row for each call of the rail, taken before it (T-1907; value = the provider asked). Seqs are taken in
 * order, so a refusal of the first attempt takes the next one (value `REFUSED`) and no later attempt can start.
 */
const ATTEMPT_KIND = 'payout_attempt';
const REFUSED = 'refused';
export const UNMATCHED_CASE = 'payout_webhook_unmatched';
export type PayoutState = 'cooling_off' | 'awaiting_second_approval' | 'submitted' | 'processing' | 'settled' | 'failed' | 'reversed' | 'rejected' | 'cancelled';
/** A second finance member rejected the payout: the transfer fails with this code before anything moved. */
export const REJECTED = 'REJECTED';
/**
 * A payout sent to the rail with no reference recorded is retried by the sweep from RETRY_AFTER_MS. When an attempt still fails
 * STRANDED_AFTER_MS after the first, it is held for a person (T-0541, T-1907, RUN-01): the rail may have it, so nothing reverses it by itself.
 */
export const RETRY_AFTER_MS = 5 * 60_000;
export const STRANDED_AFTER_MS = 30 * 60_000;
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
  /** The 24 hours passed: the transfer leaves the hold and goes on to the approval and the rail. */
  release(transfer: Transfer, now: Date): Promise<Transfer>;
  /** Approved, or no second approver needed. Opens the request on the first ask. */
  approved(transfer: Transfer, input: PayoutInput, now: Date): Promise<boolean>;
  /** A member's payout whose approval was rejected or ran out: failed, the reserve released, the approval marked expired. Undefined when it is not due. */
  expireIfDue(transfer: Transfer, input: PayoutInput, now: Date): Promise<Transfer | undefined>;
  /** True when the vendor has a payout for this transfer (its webhook finishes it). */
  atRail(transfer: Transfer): Promise<boolean>;
  /** Ends a payout whose money has gone back, or whose only attempt was refused; it is never sent. Undefined when neither. */
  finishReturned(transfer: Transfer, now: Date): Promise<Transfer | undefined>;
  /** True when the payout is held for a person: the rail is not asked again. */
  isHeld(transfer: Transfer): Promise<boolean>;
  /** The payout's transfer as it stands now. */
  current(transfer: Transfer): Promise<Transfer | undefined>;
  /** A final status the rail sent for this payout before its reference was recorded. */
  keptOutcome(transfer: Transfer, payoutId: string): Promise<{ status: 'settled' | 'failed'; failureReason?: string } | undefined>;
  /** The journal (from the reserve, or the wallet when nothing was reserved → partner_settlement) and the vendor pull, both keyed by the workflow id. */
  submit(transfer: Transfer, input: PayoutInput, workflowId: string, now: Date): Promise<{ transfer: Transfer; payout?: VendorPayout }>;
  settle(transfer: Transfer, now: Date): Promise<Transfer>;
  /** Reverses the journal and the reserve once and fails the transfer; tells the payer. */
  fail(transfer: Transfer, code: string, now: Date, reason?: string): Promise<Transfer>;
}

export interface PayoutRun {
  workflowId: string;
  transfer: Transfer;
  /** Why the run stopped short of the vendor, when it did. */
  waiting?: 'cooling_off' | 'approval' | 'review';
  replayed: boolean;
}

/**
 * The workflow body. created → (cooling off: pending_hold → pending) → (approval) → submitted (journal
 * posted, vendor asked) → settled | failed by webhook. Every step is safe to repeat; a rerun resumes.
 */
export async function runPayout(a: PayoutActivities, input: PayoutInput, workflowId: string, now: Date): Promise<PayoutRun> {
  let t = await a.begin(input, workflowId, now);
  const replayed = t.state !== 'created';
  if (t.state === 'settled' || t.state === 'failed' || t.state === 'cancelled' || t.state === 'reversed') return { workflowId, transfer: t, replayed };
  const returned = await a.finishReturned(t, now);
  if (returned) return { workflowId, transfer: returned, replayed };
  if (await a.isHeld(t)) return { workflowId, transfer: t, waiting: 'review', replayed };
  // At the rail already: its webhook finishes it. Otherwise (a `submitted` payout with no vendor ref) the rail was down, or its answer
  // was lost: it is asked again under the same key below (the journal is posted once, the vendor makes one payout).
  if (t.state === 'submitted' && (await a.atRail(t))) return { workflowId, transfer: t, replayed };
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
    t = await a.release(t, now);
  } else if (t.state === 'created' && (await a.needsCoolOff(input))) {
    const held = await a.coolOff(t, now);
    const gone = await a.reserve(held, input, now);
    return { workflowId, transfer: gone ?? held, ...(gone ? {} : { waiting: 'cooling_off' as const }), replayed };
  }
  if (!(await a.approved(t, input, now))) {
    // A rejected or lapsed approval ends the wait first (and returns the reserve); only then does a waiting payout hold funds.
    const ended = await a.expireIfDue(t, input, now);
    if (ended) return { workflowId, transfer: ended, replayed };
    const gone = await a.reserve(t, input, now);
    return gone ? { workflowId, transfer: gone, replayed } : { workflowId, transfer: t, waiting: 'approval', replayed };
  }
  let r;
  try {
    r = await a.submit(t, input, workflowId, now);
  } catch (e) {
    // `submit` holds a payout whose rail call has had no usable answer for long enough; it is never reversed here (T-1907).
    if (await a.isHeld(t).catch(() => false)) return { workflowId, transfer: (await a.current(t)) ?? t, waiting: 'review', replayed };
    throw e;
  }
  t = r.transfer;
  // It may have ended while it was being sent, and then nothing was asked of the rail or its message came first.
  if (!r.payout || t.state === 'settled' || t.state === 'failed' || t.state === 'cancelled' || t.state === 'reversed') return { workflowId, transfer: t, replayed };
  const outcome = r.payout.status === 'settled' || r.payout.status === 'failed' ? r.payout : await a.keptOutcome(t, r.payout.payoutId);
  if (outcome?.status === 'settled') t = await a.settle(t, now);
  else if (outcome?.status === 'failed') t = await a.fail(t, outcome.failureReason ?? 'PAYOUT_FAILED', now);
  return { workflowId, transfer: t, replayed };
}

export { settleKey };
/** A member's payout that has to wait moves the amount wallet → pending under this key (T-0540); `unreserveKey` reverses it, once. */
export const reserveKey = (workflowId: string): string => `${workflowId}:reserve`;
export const unreserveKey = (workflowId: string): string => `${workflowId}:unreserve`;

interface Deps {
  db: Database;
  port: PayoutPort;
  ledger: PostgresLedger;
  accounts: AccountService;
  transfers: TransferService;
  approvals: ApprovalService;
  identity: IdentityRepository;
  notify: NotifyPort;
  flags: FeatureFlags;
  provider: string;
  /** An institution's payout waits on its KYB decision (T-0621); a member's does not. */
  kyb: Pick<KybGate, 'require'>;
  /** An institution pays out only to its own verified account (T-0623, REQ-INS-012). */
  payoutAccounts: Pick<PayoutAccounts, 'requirePayee'>;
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

  async requireOn(): Promise<void> {
    if (!(await this.d.flags.isOn(PAYOUT_FLAG))) throw new DomainError('FEATURE_OFF', 'Payouts are not enabled');
  }

  /** POST /payouts: the flag, the payee (ours and the vendor's), the purse, then the workflow. */
  async request(partyId: string, body: unknown, key: string, now: Date, source: PayoutSource = { kind: 'member' }): Promise<PayoutView & { newPayee: boolean }> {
    await this.requireOn();
    // An institution pays out only while its KYB decision opens payouts (T-0621).
    if (source.kind === 'institution') await this.d.kyb.require(partyId, 'payouts');
    const existing = await this.d.transfers.byKey(key);
    if (existing) {
      if (existing.kind !== 'payout' || existing.fromPartyId !== partyId) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This Idempotency-Key already names another operation');
      const input = await this.inputFor(existing);
      return { ...(await this.view((await runPayout(this, input, key, now)).transfer)), newPayee: false };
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
    const run = await runPayout(this, input, key, now);
    return { ...(await this.view(run.transfer)), newPayee: isNew };
  }

  /**
   * A member has no second approver to ask: a payout that would need one is refused at request time rather than left waiting for nobody
   * (T-0545, F42). An institution's has its finance staff.
   */
  private refuseUnapprovable(source: PayoutSource, amount: Money): void {
    if (source.kind === 'member' && approversRequired('payout', amount) > 1) {
      throw new DomainError('VALIDATION_FAILED', 'A payout this size needs a second approver, which a member payout does not have', { limit: { minor: SECOND_APPROVER_THRESHOLD_ILS_MINOR.toString(), currency: 'ILS' } });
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
    if (!v.valid) throw new DomainError('VALIDATION_FAILED', 'The bank did not recognise this payee', { problems: v.reasons });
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
    const t = await this.d.transfers.create({ idempotencyKey: workflowId, kind: 'payout', fromPartyId: input.partyId, amount: input.amount, note: input.reference }, now);
    // T-1906: the transfer answered under the key must be this payer's payout, for this amount and reference, before anything is stored
    // beside it or driven. The first payee recorded stands.
    if (t.kind !== 'payout' || t.fromPartyId !== input.partyId) throw keyTaken();
    if (t.amount.minor !== input.amount.minor || t.amount.currency !== input.amount.currency || (t.note ?? '') !== input.reference) throw keyTaken();
    if (!(await putMarker(this.d.db, { kind: PAYEE_KIND, subjectId: t.id, seq: 0, value: input.payeeId })) && (await getMarker(this.d.db, PAYEE_KIND, t.id)) !== input.payeeId) throw keyTaken();
    // An institution payout's approval is asked for now, before any cool-off, so it records who asked (T-0628):
    // the worker's sweep rebuilds the requester from it, and without it named the institution, which let the
    // person who asked approve their own withdrawal. The request counts as their approval; a cool-off still
    // keeps a second approver from deciding until it ends.
    if (input.source.kind === 'institution') await this.requestApproval(t, input, now);
    return t;
  }

  async needsCoolOff(input: PayoutInput): Promise<boolean> {
    if (input.amount.minor <= COOL_OFF_THRESHOLD_MINOR) return false;
    const r = await this.d.db.query<{ first_settled_at: string | null }>('select first_settled_at from ops.payee where id = $1', [input.payeeId]);
    return (r.rows[0]?.first_settled_at ?? null) === null;
  }

  async coolOff(transfer: Transfer, now: Date): Promise<Transfer> {
    const submitted = transfer.state === 'created' ? await this.d.transfers.apply(transfer.id, 'submit', now, { reason: 'cooling off' }) : transfer;
    return this.d.transfers.apply(submitted.id, 'hold', now, { holdReleasesAt: new Date(now.getTime() + COOL_OFF_MS), reason: 'new payee over the threshold (REQ-PO-002)' });
  }

  release(transfer: Transfer, now: Date): Promise<Transfer> {
    return this.d.transfers.apply(transfer.id, 'release_hold', now, { reason: 'cooling off over' });
  }

  async approved(transfer: Transfer, input: PayoutInput, now: Date): Promise<boolean> {
    return (await this.requestApproval(transfer, input, now)).status === 'approved';
  }

  async atRail(transfer: Transfer): Promise<boolean> {
    // Any provider's ref counts: a payout the old rail took before the market changed provider is at a rail, and sending it again on the new one could pay twice.
    return (await this.d.db.query(`select 1 from ops.external_ref where entity_type = 'transfer' and entity_id = $1`, [transfer.id])).rows.length > 0;
  }

  async finishReturned(transfer: Transfer, now: Date): Promise<Transfer | undefined> {
    const { reversed, refused } = await this.returned(transfer);
    if (!reversed && !refused) return undefined;
    let t = (await this.d.transfers.get(transfer.id))!;
    if (this.d.transfers.isTerminal(t)) return t;
    try {
      const posted = await this.journalIdOf(settleKey(t.idempotencyKey));
      if (t.state === 'created' && posted) t = await this.markSent(t, posted, now, 'the money had gone back');
      return await this.fail(t, refused ? 'INVALID_PAYEE' : 'PAYOUT_FAILED', now, 'the money had gone back');
    } catch (e) {
      // Another run ended it meanwhile.
      const current = (await this.d.transfers.get(t.id))!;
      if (this.d.transfers.isTerminal(current)) return current;
      throw e;
    }
  }

  private async returned(transfer: Transfer): Promise<{ reversed: boolean; refused: boolean }> {
    const r = await this.d.db.query<{ reversed: boolean; refused: boolean }>(
      `select exists (select 1 from ledger.journal where idempotency_key = $1) as reversed,
              exists (select 1 from ops.workflow_marker where kind = $2 and subject_id = $3 and value = $4) as refused`,
      [`${settleKey(transfer.idempotencyKey)}:reversal`, ATTEMPT_KIND, transfer.id, REFUSED],
    );
    return r.rows[0]!;
  }

  /** Takes the next attempt's row before the rail is called; undefined when a refusal has closed the payout to further attempts. */
  private async takeAttempt(transfer: Transfer): Promise<boolean> {
    for (;;) {
      const r = await this.d.db.query<{ seq: number; closed: boolean }>(
        `select coalesce(max(seq) + 1, 0)::int as seq, coalesce(bool_or(value = $3), false) as closed from ops.workflow_marker where kind = $1 and subject_id = $2`,
        [ATTEMPT_KIND, transfer.id, REFUSED],
      );
      const { seq, closed } = r.rows[0]!;
      if (closed) return false;
      if (await putMarker(this.d.db, { kind: ATTEMPT_KIND, subjectId: transfer.id, seq, value: this.d.provider })) return true;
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
  private async holdIfUnknown(transfer: Transfer, now: Date): Promise<void> {
    const t = await this.d.transfers.get(transfer.id);
    if (!t || this.d.transfers.isTerminal(t) || (await this.isHeld(t)) || (await this.atRail(t))) return;
    if ((await this.returned(t)).reversed) return;
    // The payout journal is posted before the rail is first asked: without it the rail cannot have the payout. Its time is the first
    // attempt's (the transfer's own age would count a cool-off or an approval wait).
    const first = await this.d.db.query<{ effective_at: string | Date }>(`select effective_at from ledger.journal where idempotency_key = $1`, [settleKey(t.idempotencyKey)]);
    if (!first.rows[0] || now.getTime() - new Date(first.rows[0].effective_at).getTime() < STRANDED_AFTER_MS) return;
    await this.hold(t, now);
  }

  /**
   * Holds a payout for a person. The case first and the marker last: a run that stops in between leaves the sweep still asking for it (the
   * case is deduped, the notice keyed). A fresh payout is recorded `submitted`, which the sweep asks for while it has no reference; a
   * cooled-off one (`pending`) gets no journal id here, because the sweep leaves a `pending` payout that has one.
   */
  private async hold(transfer: Transfer, now: Date): Promise<Transfer> {
    await openCase(this.d.db, { kind: HELD_CASE, dedupeKey: `${HELD_CASE}:${transfer.id}`, severity: 'high', payload: { transferId: transfer.id, amount: toWire(transfer.amount), provider: (await this.providerOf(transfer)) ?? this.d.provider, runbook: 'RUN-01', summary: 'A payout whose outcome at the rail is not known: the money stays reserved until a person decides' }, now });
    let t = (await this.d.transfers.get(transfer.id))!;
    if (t.state === 'created') t = await this.markSent(t, (await this.journalIdOf(settleKey(t.idempotencyKey)))!, now, 'held: the outcome at the rail is not known');
    // Ended by the rail's message meanwhile: nothing to hold.
    if (this.d.transfers.isTerminal(t)) return t;
    // A notice that fails does not undo the hold; the payout reads as being checked either way.
    await this.tellPayer(t, CHECKING_TEMPLATE, `${t.idempotencyKey}:checking`).catch(() => undefined);
    await putMarker(this.d.db, { kind: HELD_KIND, subjectId: t.id, value: 'held' });
    return t;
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

  async expireIfDue(transfer: Transfer, input: PayoutInput, now: Date): Promise<Transfer | undefined> {
    // A payout whose approval was rejected or ran out ends, a member's and an institution's alike (T-0554). An institution's has nothing
    // reserved yet (T-0550), so the fail only ends the transfer; its finance staff see it in the console's payout list.
    const req = await this.d.approvals.find('payout', transfer.id);
    if (!req) return undefined;
    const open = req.status === 'pending' || req.status === 'awaiting_second_approval';
    if (open && Date.parse(req.expiresAt) > now.getTime()) return undefined;
    if (req.status === 'approved') return undefined;
    // Fail first (this releases the reserve), mark the approval after: a crash between leaves a lapsed approval the sweep still finds.
    const code = req.status === 'rejected' ? REJECTED : APPROVAL_EXPIRED;
    const failed = await this.fail(transfer, code, now, req.status === 'rejected' ? 'approval rejected' : 'approval expired');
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
    if ((purse?.available.minor ?? 0n) < input.amount.minor) return this.fail(transfer, 'INSUFFICIENT_FUNDS', now, 'the funds were spent before they were reserved');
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
      });
    } catch (e) {
      if (e instanceof DomainError && e.code === 'INSUFFICIENT_FUNDS') return this.fail(transfer, 'INSUFFICIENT_FUNDS', now, 'the funds were spent before they were reserved');
      throw e;
    }
    return undefined;
  }

  /**
   * An institution's waiting payout sets its money aside, `institution_master` → `payout_reserve` (T-0550): the master is what is
   * available, so another payout, an allowance run or the credit check no longer sees it, while the institution still owns it (the
   * statement, export and dashboard count the reserve, T-0555). The funds check runs again inside the posting transaction, under the
   * master's lock, so two payouts racing for the last of it cannot both reserve.
   */
  private async reserveInstitution(transfer: Transfer, input: PayoutInput, key: string, now: Date): Promise<Transfer | undefined> {
    const spent = 'the funds were spent before they were reserved';
    const master = await this.d.accounts.institutionAccount(input.partyId, 'ILS');
    const reserve = await this.d.accounts.institutionPayoutReserveAccount(input.partyId, 'ILS');
    if ((await this.d.accounts.institutionBalance(input.partyId, 'ILS')).minor < input.amount.minor) return this.fail(transfer, 'INSUFFICIENT_FUNDS', now, spent);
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
        async (tx) => {
          const b = await tx.query<{ balance: string }>('select coalesce(balance_minor, 0)::text as balance from ops.account_balance where account_id = $1', [master]);
          // The master is credit-normal: its ledger balance is negative while it holds money; debiting the amount must not take it past zero.
          if (BigInt(b.rows[0]?.balance ?? '0') + input.amount.minor > 0n) throw new DomainError('INSUFFICIENT_FUNDS', 'Not enough in the institution account for this payout');
        },
      );
    } catch (e) {
      if (e instanceof DomainError && e.code === 'INSUFFICIENT_FUNDS') return this.fail(transfer, 'INSUFFICIENT_FUNDS', now, spent);
      throw e;
    }
    return undefined;
  }

  /** Returns the reserve to the wallet, once (the reversal key is idempotent). Nothing to do when nothing was reserved. */
  private async unreserve(transfer: Transfer): Promise<void> {
    const id = await this.journalIdOf(reserveKey(transfer.idempotencyKey));
    if (id) await this.d.ledger.reverse(id, unreserveKey(transfer.idempotencyKey));
  }

  /** The payout's approval request, made once per transfer; a later call finds the first, with its requester. */
  private requestApproval(transfer: Transfer, input: PayoutInput, now: Date) {
    const requestedBy = input.source.kind === 'institution' ? { partyId: input.source.requestedBy, role: input.source.requesterRole } : { partyId: input.partyId, role: 'member' };
    const scope = input.source.kind === 'institution' ? input.partyId : 'platform';
    return this.d.approvals.request({ kind: 'payout', subject: transfer.id, scope, requestedBy, amount: input.amount, payload: { payeeLast4: input.payee.iban.slice(-4), reference: input.reference } }, now);
  }

  async submit(transfer: Transfer, input: PayoutInput, workflowId: string, now: Date): Promise<{ transfer: Transfer; payout?: VendorPayout }> {
    let t = transfer;
    const institution = input.source.kind === 'institution';
    // A member's payout that waited posts from its reserve; one that did not (it went straight to the rail, or it was already
    // waiting before the reserve existed) posts from the wallet as before.
    const reserved = !!(await this.journalIdOf(reserveKey(workflowId)));
    // An institution's that waited posts from its payout reserve (T-0550), one that did not from the master.
    const wallet = institution
      ? reserved
        ? await this.d.accounts.institutionPayoutReserveAccount(input.partyId, 'ILS')
        : await this.d.accounts.institutionAccount(input.partyId, 'ILS')
      : await this.d.accounts.memberAccount(input.partyId, reserved ? 'pending' : 'wallet', 'ILS');
    const partner = await this.d.accounts.systemAccount('partner_settlement', 'ILS');
    // Already there: an earlier attempt may have reached the rail.
    const askedBefore = (await this.journalIdOf(settleKey(workflowId))) !== undefined;
    const journal = await this.d.ledger.post({
      idempotencyKey: settleKey(workflowId),
      kind: PAYOUT_JOURNAL_KIND,
      transferId: t.id,
      effectiveAt: now,
      postings: [
        { accountId: wallet, currency: 'ILS', amountMinor: input.amount.minor },
        { accountId: partner, currency: 'ILS', amountMinor: -input.amount.minor },
      ],
      // An institution's payout carries its id, so the monthly export reads it (T-0527), and the payee's name for that row.
      metadata: { workflowId, payeeId: input.payeeId, payeeLast4: input.payee.iban.slice(-4), reference: input.reference, provider: this.d.provider, ...(institution ? { institutionId: input.partyId, payeeName: input.payee.name } : {}) },
    });
    const back = await this.finishReturned(t, now);
    if (back) return { transfer: back };
    // An unanswered attempt made on one provider is never made on another: a person decides.
    if (((await this.providerOf(t)) ?? this.d.provider) !== this.d.provider) {
      await this.hold(t, now);
      throw mapPayoutError(new PayoutError('PROVIDER_UNAVAILABLE', 'the payout was asked of another provider'));
    }
    // Refused and closed by another run since the check above.
    if (!(await this.takeAttempt(t))) return { transfer: (await this.finishReturned(t, now))! };
    let payout: VendorPayout;
    try {
      payout = await this.d.port.createPayout({ payee: input.payee, amount: input.amount, reference: input.reference }, workflowId);
    } catch (e) {
      if (e instanceof PayoutError && e.code === 'PROVIDER_UNAVAILABLE') {
        // The rail is down: the money is reserved on the journal and the same key retries the pull.
        // Past a cool-off (`pending`) the journal is not recorded on the transfer, which is what keeps the sweep asking.
        if (t.state === 'created') await this.markSent(t, journal.id, now, 'vendor unavailable; retry');
        await this.holdIfUnknown(t, now);
        throw mapPayoutError(e);
      }
      if (e instanceof PayoutError && e.code === 'INVALID_PAYEE') {
        // Only a refusal of the only attempt returns the money: another one, whose answer was never had or is still to come, is for a
        // person (T-1907). Taking the next seq decides it, so no attempt can start after it.
        const only = !askedBefore && (await putMarker(this.d.db, { kind: ATTEMPT_KIND, subjectId: t.id, seq: 1, value: REFUSED }));
        if (!only) {
          await this.hold(t, now);
          throw mapPayoutError(e);
        }
        await this.d.ledger.reverse(journal.id, `${settleKey(workflowId)}:reversal`);
        await this.unreserve(t);
        if (t.state === 'created') await this.d.transfers.apply(t.id, 'submit', now, { journalId: journal.id });
        await this.d.transfers.apply(t.id, 'fail', now, { failureCode: 'INVALID_PAYEE', reason: e.message.slice(0, 200) });
        throw mapPayoutError(e);
      }
      await this.holdIfUnknown(t, now);
      throw mapPayoutError(e);
    }
    await linkRef(this.d.db, { entityType: 'transfer', entityId: t.id, provider: this.d.provider, externalId: payout.payoutId });
    // A payout that cooled off is already past 'submitted' (pending after the hold); it keeps the journal id and
    // waits for the rail's webhook there. A fresh one moves to submitted now.
    t = await this.markSent(t, journal.id, now, 'sent to the rail');
    return { transfer: t, payout };
  }

  async settle(transfer: Transfer, now: Date): Promise<Transfer> {
    const t = await this.d.transfers.apply(transfer.id, 'settle', now, { reason: 'rail settled' });
    const payeeId = await this.payeeIdOf(t.id);
    if (payeeId) await this.d.db.query(`update ops.payee set first_settled_at = coalesce(first_settled_at, $2) where id = $1`, [payeeId, now]);
    return t;
  }

  async fail(transfer: Transfer, code: string, now: Date, reason = 'rail failed'): Promise<Transfer> {
    let reversalJournalId: string | undefined;
    // The payout journal, by key when the transfer does not carry it (a cooled-off payout the rail never took stays `pending` with its journal posted).
    const posted = transfer.journalId ?? (await this.journalIdOf(settleKey(transfer.idempotencyKey)));
    if (posted) reversalJournalId = (await this.d.ledger.reverse(posted, `${settleKey(transfer.idempotencyKey)}:reversal`)).id;
    await this.unreserve(transfer);
    const t = await this.d.transfers.apply(transfer.id, 'fail', now, { failureCode: code, reason, ...(reversalJournalId ? { reversalJournalId } : {}) });
    // The payout has ended and its money is back: a notice that fails does not turn that into an error.
    await this.tellPayer(t, FAILED_TEMPLATE, `${t.idempotencyKey}:failed`, code).catch(() => undefined);
    return t;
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
    if (p?.ignored !== undefined) await this.keepForStaff(event, 'unknown_to_provider', now);
    if (!p?.payout) return undefined;
    const found = (await this.byVendorPayout(p.payout.payoutId)) ?? (p.idempotencyKey ? await this.sentUnrecorded(p.idempotencyKey) : undefined);
    if (!found) {
      await this.keepForStaff(event, 'no_reference', now, p.payout);
      return undefined;
    }
    if (fromWire(p.payout.amount).minor !== found.amount.minor) throw new DomainError('VALIDATION_FAILED', 'Webhook amount differs from the payout');
    let transfer = found;
    if (this.d.transfers.isTerminal(transfer)) {
      if (p.payout.status === 'settled' && transfer.state !== 'settled') await this.keepForStaff(event, 'paid_after_ended', now, p.payout, transfer.id);
      return transfer;
    }
    const back = await this.finishReturned(transfer, now);
    if (back) {
      if (p.payout.status === 'settled') await this.keepForStaff(event, 'paid_after_ended', now, p.payout, back.id);
      return back;
    }
    if (!(await this.atRail(transfer))) {
      await linkRef(this.d.db, { entityType: 'transfer', entityId: transfer.id, provider: this.d.provider, externalId: p.payout.payoutId });
      transfer = await this.markSent(transfer, (await this.journalIdOf(settleKey(transfer.idempotencyKey)))!, now, 'matched by the rail\'s webhook');
    }
    if (p.payout.status === 'settled') return this.settle(transfer, now);
    if (p.payout.status === 'failed') return this.fail(transfer, p.payout.failureReason ?? 'PAYOUT_FAILED', now);
    return transfer;
  }

  /** The payout under our key that was sent (its journal is posted) and has no rail reference yet. */
  private async sentUnrecorded(key: string): Promise<Transfer | undefined> {
    const t = await this.d.transfers.byKey(key);
    if (!t || t.kind !== 'payout' || (await this.atRail(t)) || (await this.journalIdOf(settleKey(key))) === undefined) return undefined;
    return t;
  }

  private async keepForStaff(event: InboundEvent, reason: 'no_reference' | 'unknown_to_provider' | 'paid_after_ended', now: Date, payout?: { payoutId: string; status: string; amount: { minor: string; currency: string } }, transferId?: string): Promise<void> {
    await openCase(this.d.db, {
      kind: UNMATCHED_CASE,
      // One case for each payout and status however often the rail repeats it.
      dedupeKey: `${UNMATCHED_CASE}:${event.provider}:${payout ? `${payout.payoutId}:${payout.status}` : event.eventId}`,
      severity: 'high',
      payload: { provider: this.d.provider, eventId: event.eventId, reason, ...(payout ? { payoutId: payout.payoutId, status: payout.status, amount: payout.amount } : {}), ...(transferId ? { transferId } : {}), runbook: 'RUN-01', summary: `A payout status message for a person to check (${reason.replace(/_/g, ' ')})` },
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
   * row is locked (the approval service's hook; its expiry write stays its own), and what it throws records no decision.
   */
  async decide(transferId: string, institutionId: string, by: { partyId: string; role: 'finance' | 'org_admin' }, decision: 'approve' | 'reject', now: Date, reason?: string, check?: (tx: SqlClient) => Promise<void>): Promise<Transfer> {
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
    if (decision === 'reject') await this.unreserve(t);
    if (decision === 'reject') return this.d.transfers.apply(t.id, 'fail', now, { failureCode: REJECTED, reason: 'rejected by a second finance member' });
    if (after.status !== 'approved') return t;
    return (await runPayout(this, await this.inputFor(t), t.idempotencyKey, now)).transfer;
  }

  /**
   * POST /payouts/{id}/cancel (T-0556): a member ends their own payout while it still cools off. The transition goes first: it is
   * taken under the transfer's row lock and the state machine refuses `cancel` from anything but `pending_hold`, so it cannot
   * succeed once the release has moved the payout on, and the reserve is returned only after it did (never both a cancelled payout
   * and a payout that went to the rail on money already given back). A crash between the two leaves a cancelled payout whose
   * reserve a replay returns (the reversal key is idempotent). Another member's payout and an institution's are not found.
   */
  async cancel(transferId: string, partyId: string, now: Date): Promise<PayoutView> {
    const t = /^[0-9a-f-]{36}$/i.test(transferId) ? await this.d.transfers.get(transferId) : undefined;
    if (!t || t.kind !== 'payout' || t.fromPartyId !== partyId || (await this.sourceOf(t)).kind !== 'member') throw new DomainError('NOT_FOUND', 'Payout not found');
    if (t.state === 'cancelled') {
      await this.unreserve(t);
      return this.view(t);
    }
    if (t.state !== 'pending_hold') throw new DomainError('IDEMPOTENCY_CONFLICT', 'This payout is no longer cooling off and cannot be cancelled');
    const cancelled = await this.d.transfers.apply(t.id, 'cancel', now, { reason: 'cancelled by the member during the cool-off' });
    await this.unreserve(cancelled);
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
    return { partyId: t.fromPartyId!, source: await this.sourceOf(t), payeeId: row.id, payee: { iban: row.iban, name: row.name }, amount: money(t.amount.minor, 'ILS'), reference: t.note ?? '' };
  }

  /** An institution's payout is the one whose from party is an institution; its requester is the approval's. */
  private async sourceOf(t: Transfer): Promise<PayoutSource> {
    const r = await this.d.db.query<{ requested_by: string | null }>(
      `select (select a.requested_by from ops.approval_request a where a.kind = 'payout' and a.subject = $2) as requested_by from org.institution i where i.id = $1`,
      [t.fromPartyId, t.id],
    );
    const row = r.rows[0];
    if (!row) return { kind: 'member' };
    return { kind: 'institution', requestedBy: row.requested_by ?? t.fromPartyId!, requesterRole: 'finance' };
  }

  /** Payouts waiting on a cooling-off that ended, or an approval that landed, and those whose money went back and are still to be ended. */
  async resumable(now: Date, limit = 100): Promise<Transfer[]> {
    const r = await this.d.db.query<{ id: string }>(
      `select t.id from ops.transfer t where t.kind = 'payout' and t.market = $3 and ((
          t.state in ('created', 'submitted', 'pending')
          and (exists (select 1 from ledger.journal j where j.idempotency_key = t.idempotency_key || ':settle:reversal')
            or exists (select 1 from ops.workflow_marker r where r.kind = '${ATTEMPT_KIND}' and r.subject_id = t.id and r.value = '${REFUSED}'))
        ) or ((
          (t.state = 'pending_hold' and t.hold_releases_at <= $1)
          or (t.state = 'pending_hold' and t.hold_releases_at > $1
              and not exists (select 1 from ledger.journal j where j.idempotency_key = t.idempotency_key || ':reserve'))
          or (t.state in ('created', 'pending') and t.journal_id is null and exists (select 1 from ops.approval_request a where a.kind = 'payout' and a.subject = t.id::text and a.status = 'approved'))
          or (t.state = 'submitted' and t.journal_id is not null and t.updated_at <= $1::timestamptz - ($4 * interval '1 millisecond')
              and not exists (select 1 from ops.external_ref x where x.entity_type = 'transfer' and x.entity_id = t.id))
          or (t.state in ('created', 'pending') and t.journal_id is null
              and exists (select 1 from ops.approval_request a where a.kind = 'payout' and a.subject = t.id::text and (a.status in ('rejected', 'expired') or (a.status in ('pending', 'awaiting_second_approval') and a.expires_at <= $1))))
       ) and not exists (select 1 from ops.workflow_marker h where h.kind = '${HELD_KIND}' and h.subject_id = t.id and h.seq = 0)
         )) order by t.created_at limit $2`,
      [now, limit, this.d.transfers.market, RETRY_AFTER_MS],
    );
    return this.d.transfers.getMany(r.rows.map((row) => row.id));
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

  private async tellPayer(t: Transfer, template: string, key: string, reason?: string): Promise<void> {
    // An institution has no devices; its finance staff see the payout in the console's payout list (I09).
    if ((await this.sourceOf(t)).kind === 'institution') return;
    const devices = await this.d.identity.listDevices(t.fromPartyId!);
    const locale = await memberLanguage(this.d.db, t.fromPartyId!);
    for (const d of devices) {
      if (!d.pushToken) continue;
      await this.d.notify.send({ channel: 'push', to: d.pushToken, template, locale, data: { amount: noticeAmount(t.amount, locale), ...(reason ? { reason } : {}), transferId: t.id }, category: 'money' }, `${key}:${d.deviceId}`);
    }
  }
}

const keyTaken = () => new DomainError('IDEMPOTENCY_CONFLICT', 'This Idempotency-Key already names another operation');

function mapPayoutError(e: unknown): Error {
  if (e instanceof PayoutError) {
    if (e.code === 'PROVIDER_UNAVAILABLE') return new DomainError('PROVIDER_UNAVAILABLE', 'Payouts are temporarily unavailable; try again with the same key');
    if (e.code === 'INVALID_PAYEE') return new DomainError('VALIDATION_FAILED', 'The bank did not recognise this payee', { problems: e.message.split(',') });
    if (e.code === 'VALIDATION_FAILED') return new DomainError('VALIDATION_FAILED', e.message);
  }
  return e as Error;
}
