// Closure (T-0504, REQ-WAL-005): a member closes their account only once every purse is empty. What
// remains is returned to where it came from: refunds against the member's settled loads, newest first,
// through FundingPort.refund, each a transfer of kind 'refund' keyed `closure:{partyId}:{loadTransferId}`.
// The amount is set aside before the vendor is asked (T-2011): wallet → the member's `pending` under `{key}:hold`,
// posted only while the wallet holds it. The vendor's yes posts pending → partner_settlement under `{key}:settle`; its no
// returns the amount under `{key}:hold:reversal` and the refund ends `failed`, final for that load. While the answer is not
// known the refund stays `submitted` with the amount aside, and the next Close, or the worker's sweep (T-2014,
// refund-follow.ts), takes it up from the step it stopped at, at the provider that holds its load and at no other. A
// wallet that is short when the amount is to be set aside ends the refund `cancelled`, never sent; a later Close refunds the
// load under the key with a number (`:2`, `:3`). A refund submitted before T-2011 has no set-aside and settles from the wallet.
// A provider that cannot make a refund at all (UNSUPPORTED_METHOD, T-2132) ends nothing: the refund stays `submitted` with its amount aside, is marked
// to be paid by hand with one case for finance, and it is never sent again. The closure reads `refunding` until the refund has ended. A refund the
// provider has a reference for is not marked; a reference that another run kept after the mark is read as any other, and finance's case says so.
// A marked refund is ended by two finance members (T-2133, admin/closure-refunds.ts). Paid at the bank: its settle journal is posted under its own
// key, to the accounts of a refund at the provider, and the refund settles; the closing step follows. Not paid: the set-aside goes back to the
// wallet, the refund ends `failed`, and its load is refunded again by the next Close. Neither is done while the provider may still pay it, and a
// provider that says it has such a refund afterwards is a case.
// A load is refunded only while each of its journals is in force (T-2013), read at the create and at the submit under the lock of the load's row,
// where a ledger correction of the load looks for the refund. A refund refused at the submit gets its set-aside back and ends `cancelled`.
// No refund is begun and the account is not closed while a payout of the member has no final state (T-1925, REQ-PO-002): the bank may still
// return its money. The answer is `blocked` HOLDS_OUTSTANDING, read before the first refund and again inside the closing transaction.
// The only active admin of an institution names another admin before closing (T-2120, REQ-INS-020): `blocked` LAST_INSTITUTION_ADMIN, read
// before anything else and again inside the closing transaction. It writes no case and changes nothing.
// The account closes the moment the last purse reads zero (REQ-WAL-005): sessions no longer sign in, auto-reload is off, and the audit
// chain carries the closure. After that commit every session of the member ends, and then a staff membership (T-2121, REQ-INS-020).
// Money that has no load behind it (received by transfer) cannot be refunded
// here and waits on a payout (T-0510): the closure reports it as blocked rather than guessing.
// A load that converted into the other purse (T-0517) refunds to its source in the instrument currency at
// the load's own club rate (T-0521, ADR-014 decision 12), so neither side gains from a rate move between
// the load and the closure. The club keeps the load's markup (T-0523, ADR-015): the conversion was
// delivered, so what is left in the purse goes back at the rate before markup, rounded down, and never
// more than the load paid. No second markup is charged on the way back.
import { DomainError, money, toWire, type Currency, type Money, type Posting } from '@zuz/domain';
import { FundingError, isMemberAccountPort, MemberAccountError, RATE_SCALE, type FundingPort, type Refund } from '@zuz/ports';
import { lockInstitutionAdmins, lockStaffPerson, otherActiveAdmins } from '../admin/institutions.ts';
import type { IdentityRepository } from '../auth/repository.ts';
import type { TokenService } from '../auth/tokens.ts';
import type { SocialTokenRevoker } from '../auth/social.ts';
import { inForce } from '../approvals/ledger-correction.ts';
import type { ApprovalService } from '../approvals/service.ts';
import type { AuditService } from '../audit/service.ts';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { Database, SqlClient } from '../db.ts';
import { ERASURE_FLAG, type ErasureService } from '../identity/erasure.ts';
import { CURRENCIES, type AccountService } from '../ledger/accounts.ts';
import { PostgresLedger } from '../ledger/post.ts';
import { PER_DIEM_NOTE, STORED_NOTE } from '../institutions/allowance/activities.ts';
import { linkRef, refOf } from '../ops/external-ref.ts';
import { getMarker, putMarker } from '../ops/workflow-marker.ts';
import { CLOSED_MARKER, endGrantsOnce, endSessionsOnce, endStaffOnce, eraseOnce, recordClosedOnce, revokeOnce } from './closure-audit.ts';
import { endGrantsFor } from '../oauth/grants.ts';
import { TransferService, type Transfer, type TransferConversion } from '../transfers/service.ts';
import { holdKey, settleKey } from '../transfers/journal-keys.ts';
import { TERMINAL_STATES } from '../transfers/state-machine.ts';
import { reopenableCase } from './load-cases.ts';
import { BY_HAND_CASE, BY_HAND_MARKER, byHandCaseKey, closureRefundPrefix, endedByHand, loadOfRefund, paidByHand, PROVIDER_AFTER_HAND, refundCaseKey, refundKey } from './load-refunds.ts';
import { openCase } from '../ops/cases.ts';
import { OPEN_SETTLE_MS, openAttemptCreatedAt, PERDIEM_ACCOUNT_REF, PERDIEM_OPEN_UNCONFIRMED_CASE, perDiemOpenUnconfirmedKey, unresolvedOpenAttempts } from './member-accounts.ts';
import { RAIL_CASE, railCaseKey as creditRailCaseKey, STUCK_CASE as CREDIT_STUCK_CASE, stuckCaseKey as creditStuckCaseKey } from './per-diem-credit.ts';
import { NOTE_PREFIX, legKey, parseMoveNote, STUCK_CASE as MOVE_STUCK_CASE, stuckCaseKey as moveStuckCaseKey } from './per-diem-move.ts';
import { RESUME_BLOCKED_CASE, resumeBlockedKey } from './per-diem-move-resume.ts';

export { refundKey };
export const REFUND_JOURNAL_KIND = 'refund';
/** The journal that sets a refund's amount aside (T-2011). */
export const REFUND_HOLD_JOURNAL_KIND = 'refund_hold';
/** The failure code of a refund that finance did not pay by hand (T-2133): its load can be refunded again. */
export const NOT_PAID_CODE = 'NOT_PAID';
export type ClosureState = 'open' | 'refunding' | 'blocked' | 'closed';
export type BlockedReason = 'HOLDS_OUTSTANDING' | 'OVERDRAWN' | 'NO_REFUND_SOURCE' | 'REFUND_FAILED' | 'PER_DIEM_OPEN' | 'LAST_INSTITUTION_ADMIN';
/** T-1332 (REQ-WAL-010): why a per-diem account stops the closure. */
export type PerDiemBlockWhy = 'account_open' | 'unreadable' | 'unknown_account' | 'money_in_flight' | 'open_unconfirmed';
export const PER_DIEM_CLOSURE_CASE = 'per_diem_closure_blocked';
export const perDiemClosureCaseKey = (partyId: string): string => `per-diem-closure:${partyId}`;

/** One per-diem account ref stored for an enrolment (any provider). */
export interface PerDiemRef {
  enrolmentId: string;
  provider: string;
  externalId: string;
}
/** The gate's decision: pass (undefined) or block, with why and the enrolments whose account blocks. Separate from the case write (T-1335 writes it after its commit). */
export interface PerDiemBlock {
  why: PerDiemBlockWhy;
  enrolmentIds: string[];
  /** T-1337, `open_unconfirmed` only: the enrolment and attempt number of each open whose bank answer is not accounted for. */
  attempts?: OpenAttempt[];
}
/** An unresolved per-diem open attempt (T-1337). */
export interface OpenAttempt {
  enrolmentId: string;
  seq: number;
}

const lateral = (leg: string, alias: string): string =>
  `left join lateral (select t.state, t.kind = 'p2p' and t.from_party_id is null and t.to_party_id is not null and t.note = o.note as ok from ops.transfer t where t.idempotency_key = left(o.idempotency_key, -length($2::text)) || ${leg}::text and right(o.idempotency_key, length($2::text)) = $2::text) ${alias} on true`;
const TRANSFER_COLUMNS = `o.id, o.idempotency_key as key, o.kind::text as kind, o.state::text as state, o.note`;

/**
 * The statement `unresolvedPerDiemMoney` runs (T-1333), exported so its plan test and the desktop handoff run the real text (T-1344). Binds: `$1`
 * the member's enrolment ids, `$2` `:out`, `$3` `:in`, `$4` `:undo`, `$5` the member's party id. The note filters are literals from the owning
 * modules, never bind parameters, so the partial indexes below apply. Which index serves each arm:
 *  - sender (`from_party_id = $5`): `(from_party_id, created_at desc)` (0003);
 *  - recipient (a first leg of someone else's move naming the member's enrolment as recipient, in every state): `transfer_per_diem_recipient_idx`
 *    (ledger 0048, partial expression index on `split_part(note, ':', 3)`; T-1322's 0047 is limited to submitted and settled legs and cannot
 *    serve it). The `from_party_id <> $5` stays a filter. Keep this arm's `split_part` condition, `kind`, `to_party_id`, `from_party_id` and
 *    `note like` predicates spelled as the index has them, or the planner cannot use it (closure-money-index.test.ts pins both sides);
 *  - credit (`kind = 'allowance'`, `to_party_id = $5`): `(to_party_id, created_at desc)` (0003);
 *  - the sibling lookups (`in`, `undo`): the unique `idempotency_key`.
 */
export const UNRESOLVED_PER_DIEM_SQL = `select ${TRANSFER_COLUMNS}, i.state::text as in_state, coalesce(i.ok, false) as in_ok, u.state::text as undo_state, coalesce(u.ok, false) as undo_ok
       from ops.transfer o ${lateral('$3', 'i')} ${lateral('$4', 'u')}
      where o.kind = 'p2p' and o.from_party_id = $5 and o.to_party_id is null and o.note like '${NOTE_PREFIX}%' and split_part(o.note, ':', 2) = any($1::text[])
     union all
     select ${TRANSFER_COLUMNS}, i.state::text as in_state, coalesce(i.ok, false) as in_ok, u.state::text as undo_state, coalesce(u.ok, false) as undo_ok
       from ops.transfer o ${lateral('$3', 'i')} ${lateral('$4', 'u')}
      where split_part(o.note, ':', 3) = any($1::text[]) and o.kind = 'p2p' and o.to_party_id is null and o.from_party_id is not null and o.note like '${NOTE_PREFIX}%' and o.from_party_id <> $5
     union all
     select ${TRANSFER_COLUMNS}, null, false, null, false
       from ops.transfer o
      where o.kind = 'allowance' and o.to_party_id = $5`;

/**
 * T-1333 (REQ-WAL-011): true while per-diem money to or from one of the member's enrolments is not proven ended, read from Zuz's own rows
 * (`ops.transfer`, `ops.case`) only, so a bank outage cannot hide it. A SQL client in (T-1335 passes its transaction), a boolean out; no
 * enrolment, no query. Two-party ledger sends are never per-diem legs: a move's first leg has no `to_party_id`, a credit has no `from_party_id`.
 *  - A MOVE (a first leg whose note `parseMoveNote` reads, naming one of the enrolments as sender or recipient) ends only when its `in` leg or
 *    its `undo` leg settled with the `out` leg settled, or its `out` leg failed (a recorded bank rejection, or T-1336's refusal: the sender's
 *    money never left), and no leg of it reads `reversed` (a staff reversal after the move settled reopens it). Siblings match as T-1321
 *    matches them: the same note and the sides of the leg; a foreign row under a sibling key is not a leg. Everything else is unresolved
 *    (held, cancelled, reversed and a missing sibling included); a resolved case does not end it.
 *  - A CREDIT (kind `allowance`, to the member, a `PER_DIEM_NOTE` note naming one of the enrolments) ends only when `settled` or `failed`.
 *  - An open or investigating case on a move (stuck, resume-blocked) or on a credit (stuck, rail conflict) blocks even when the leg reads ended.
 *    The rail arm reads every `allowance` to the member, whatever its note: `railConflict` opens its case on the ledger-made row under the key.
 */
export async function unresolvedPerDiemMoney(db: Pick<SqlClient, 'query'>, partyId: string, enrolmentIds: readonly string[]): Promise<boolean> {
  if (enrolmentIds.length === 0) return false;
  const mine = new Set(enrolmentIds);
  const out = legKey('', 'out');
  // The statement is UNRESOLVED_PER_DIEM_SQL; the enrolment ids are read from the note by `parseMoveNote` / `STORED_NOTE` below, the SQL only
  // narrows to rows naming one of them.
  const rows = await db.query<TransferRow>(UNRESOLVED_PER_DIEM_SQL, [[...mine], out, legKey('', 'in'), legKey('', 'undo'), partyId]);
  const caseKeys: string[] = [];
  for (const r of rows.rows) {
    if (r.kind === 'allowance') {
      // A ledger-path allowance under a key a per-diem credit then used (no per-diem note) is the one an `allowance_rail_conflict` case names:
      // `railConflict` writes that case for the row under the key, found here by `to_party_id` = the member (a conflicting row addressed to
      // anyone else is not found: the case can only be matched through the member's own rows).
      if (!(r.note ?? '').startsWith(PER_DIEM_NOTE)) {
        caseKeys.push(creditRailCaseKey(r.key));
        continue;
      }
      const named = STORED_NOTE.exec(r.note ?? '')?.[1];
      if (named === undefined || !mine.has(named)) continue;
      if (r.state !== 'settled' && r.state !== 'failed') return true;
      caseKeys.push(creditStuckCaseKey(r.key), creditRailCaseKey(r.key));
      continue;
    }
    const m = parseMoveNote(r.note);
    if (!m || (!mine.has(m.senderEnrolmentId) && !mine.has(m.recipientEnrolmentId))) continue;
    // Ended only when no leg was reversed (`settled` to `reversed` is allowed) and `out` is final: failed (the sender's money never left), or
    // settled with `in` or `undo` settled. A foreign row under a sibling key (`ok` false) is not a leg.
    const reversed = r.state === 'reversed' || (r.in_ok && r.in_state === 'reversed') || (r.undo_ok && r.undo_state === 'reversed');
    const ended = !reversed && (r.state === 'failed' || (r.state === 'settled' && ((r.in_ok && r.in_state === 'settled') || (r.undo_ok && r.undo_state === 'settled'))));
    if (!ended) return true;
    const workflowId = r.key.endsWith(out) ? r.key.slice(0, -out.length) : undefined;
    caseKeys.push(resumeBlockedKey(workflowId, r.id));
    if (workflowId !== undefined) caseKeys.push(moveStuckCaseKey(workflowId));
  }
  if (caseKeys.length === 0) return false;
  const open = await db.query(`select 1 from ops.case where dedupe_key = any($1::text[]) and kind = any($2::text[]) and status in ('open', 'investigating') limit 1`, [caseKeys, [MOVE_STUCK_CASE, RESUME_BLOCKED_CASE, CREDIT_STUCK_CASE, RAIL_CASE]]);
  return open.rows.length > 0;
}

interface TransferRow {
  id: string;
  key: string;
  kind: string;
  state: string;
  note: string | null;
  in_state: string | null;
  in_ok: boolean;
  undo_state: string | null;
  undo_ok: boolean;
}

export interface ClosureView {
  state: ClosureState;
  balances: { currency: Currency; available: ReturnType<typeof toWire>; holds: ReturnType<typeof toWire> }[];
  refunds: { id: string; amount: ReturnType<typeof toWire>; state: 'pending' | 'settled' | 'failed'; failureCode?: string }[];
  blockedReason?: BlockedReason;
  closedAt?: string;
}

interface Deps {
  db: Database;
  port: FundingPort;
  ledger: PostgresLedger;
  accounts: AccountService;
  transfers: TransferService;
  identity: IdentityRepository;
  audit: AuditService;
  /** End the closed member's sessions and staff membership (T-2121). */
  tokens: Pick<TokenService, 'revokeAll'>;
  approvals: ApprovalService;
  provider: string;
  /** Revokes the member's Apple token once the account is closed (T-0692). */
  revoker: SocialTokenRevoker;
  /** Erases the closed member's contact data (T-1261); used only while phase1.accountErasure is on. */
  erasure?: ErasureService;
  flags?: FeatureFlags;
  /** The `member-account` binding, when one exists (T-1332): the port is checked with `isMemberAccountPort` before it is read. */
  perDiem?: { port: unknown; provider: string };
}

const openUnconfirmed = (attempts: OpenAttempt[]): PerDiemBlock => ({ why: 'open_unconfirmed', enrolmentIds: [...new Set(attempts.map((a) => a.enrolmentId))], attempts });
const refKey = (r: PerDiemRef): string => `${r.enrolmentId}|${r.provider}|${r.externalId}`;
export const refundSettleKey = settleKey;
const loadOf = (t: Transfer): string => loadOfRefund(t.idempotencyKey);
/** Thrown by the guard of a refund's create and submit: the load is not settled, or one of its journals is not in force (T-2013). */
class LoadNotStanding extends Error {}
const isOpen = (t: Transfer): boolean => !TERMINAL_STATES.has(t.state);
const unavailable = (): DomainError => new DomainError('PROVIDER_UNAVAILABLE', 'Funding is temporarily unavailable; try again');
const stillPayable = (): DomainError => new DomainError('IDEMPOTENCY_CONFLICT', 'The provider has this refund and may still pay it');
/** A caller's open transaction as the database of a ledger or a transfer write, which then commits with it. */
const inTransaction = (tx: SqlClient): Database => ({ query: tx.query, transaction: async (fn) => fn(tx) });

export class ClosureService {
  private readonly d: Deps;
  constructor(d: Deps) {
    this.d = d;
  }

  /** POST /me/closure: start, or continue, closing the member's account. Idempotent: every call reports the current state. */
  async close(partyId: string, now: Date): Promise<ClosureView> {
    const user = await this.d.identity.findUser(partyId);
    if (!user) throw new DomainError('NOT_FOUND', 'Account not found');
    if (user.status === 'closed') {
      // A retry mends a closure that stopped between the status and the revoke or the erase (T-0692); with no token left it is a no-op.
      await this.mend(partyId, (await this.refundTransfers(partyId)).filter((t) => t.state === 'settled').map((t) => t.id), now);
      return this.status(partyId, now);
    }
    // T-2120: asked first of all, so a member it blocks keeps their money and auto-reload as they are. `settle` asks again under its locks.
    if (await this.isLastAdmin(partyId)) return this.blocked(partyId, 'LAST_INSTITUTION_ADMIN', now);
    // Refunds already begun come first, each from the step it stopped at, before the per-diem gate: that one stands before a new refund and the
    // closing. A load whose refund is cancelled now waits for the next Close.
    const cancelled = new Set<string>();
    for (const t of (await this.refundTransfers(partyId)).filter(isOpen)) if ((await this.takeUp(t, now)).state === 'cancelled') cancelled.add(loadOf(t));
    const gated = await this.perDiemBlocked(partyId, now);
    if (gated) return gated;
    if (await this.payoutOpen(partyId)) return this.blocked(partyId, 'HOLDS_OUTSTANDING', now);
    const found = await this.balances(partyId);
    const reason = blockedBy(found);
    if (reason) return this.blocked(partyId, reason, now);
    await this.d.db.query(`update ops.auto_reload set enabled = false, updated_at = $2 where party_id = $1 and enabled`, [partyId, now]);

    for (const currency of CURRENCIES) {
      if (leftToRefund(found, currency) <= 0n) continue;
      for (const load of await this.refundableLoads(partyId, currency)) {
        if (cancelled.has(load.transferId)) continue;
        const left = leftToRefund(await this.balances(partyId), currency);
        if (left <= 0n) break;
        const amount = money(left < load.refundable ? left : load.refundable, currency);
        // A key another Close used first answers with its transfer: the amount is that transfer's.
        const t = await this.d.transfers
          .create({ idempotencyKey: load.nextKey, kind: 'refund', fromPartyId: partyId, amount, ...(load.converted ? { conversion: backToSource(load, amount) } : {}) }, now, (tx) => this.loadStands(tx, load.transferId))
          .catch((e: unknown) => {
            // Corrected since the loads were read: there is no refund of it, and the next load has its turn.
            if (e instanceof LoadNotStanding) return undefined;
            throw e;
          });
        if (t) await this.takeUp(t, now);
      }
    }
    return this.settle(partyId, now);
  }

  /**
   * GET /me/closure: where the closure stands; pending refunds are asked about at the vendor. It sends no refund, and like the worker it takes no
   * closing step for a refund made before the member's latest recovery (T-2014): then it answers `open`, and the member's next Close closes.
   */
  async status(partyId: string, now: Date): Promise<ClosureView> {
    const user = await this.d.identity.findUser(partyId);
    if (!user) throw new DomainError('NOT_FOUND', 'Account not found');
    if (user.status === 'closed') return this.view(partyId, 'closed', now);
    const open = (await this.refundTransfers(partyId)).filter(isOpen);
    if (open.length === 0) return this.view(partyId, 'open', now);
    const pending = open.filter((t) => t.state === 'submitted');
    // One query for every pending refund's vendor id; the vendor reads and applyRefund still run one at a time, in refund order.
    const refundIds = await this.vendorRefundsOf(pending.map((t) => t.id));
    for (const sent of pending) {
      const t = await this.recordEnd(sent, now);
      const refundId = refundIds.get(t.id);
      if (refundId && t.state === 'submitted') await this.applyRefund(t, await this.readRefund(refundId), now);
    }
    return this.settle(partyId, now, open[0]);
  }

  /**
   * The worker's turn of one refund that is under way (T-2014): the steps of a Close from the one it stopped at, and when they leave it settled the
   * closing step with all its gates. It begins no refund. It never goes on with a Close that was asked for before the member's latest account
   * recovery: a refund of it that was not sent `waits` while the hold lasts and then ends `cancelled`, its set-aside back in the wallet; one that was
   * sent is followed to its end, and the account is not closed. An account that this leaves open is closed by the member's next Close.
   */
  async follow(refundId: string, now: Date): Promise<{ waits: boolean }> {
    const refund = await this.d.transfers.get(refundId);
    if (!refund || !isOpen(refund)) return { waits: false };
    const until = refund.state === 'created' ? await this.recoveredSince(this.d.db, refund) : undefined;
    if (until && until > now) return { waits: true };
    const t = until ? await this.orAsItStands(refund, () => this.withdraw(refund, now, 'asked for before an account recovery', { beforeRecovery: true })) : await this.takeUp(refund, now, true);
    if (t.state === 'settled') await this.settle(t.fromPartyId!, now, t, true);
    return { waits: t.state === 'created' && (await this.recoveredSince(this.d.db, t)) !== undefined };
  }

  // ---- the pieces ----

  /**
   * When the hold ends, or ended, of an account recovery that began after this refund was made; undefined without one. The row of the member's latest
   * recovery stays after its hold. Close is refused in a hold, so a refund made before the hold's end is of a Close from before the recovery.
   */
  private async recoveredSince(db: Pick<SqlClient, 'query'>, refund: Transfer): Promise<Date | undefined> {
    const r = await db.query<{ until: Date }>('select until from identity.restriction where party_id = $1 and until > $2', [refund.fromPartyId, refund.createdAt]);
    return r.rows[0] && new Date(r.rows[0].until);
  }

  /**
   * One refund, from the step it is at to where the vendor's answer leaves it (T-2011). Each step is keyed, so a run that stopped is finished by
   * the next, and two runs at once take the same steps. No lock and no transaction is held at a call of the vendor. A refund whose load has no
   * reference at the bound provider stays as it stands (T-2014): nothing is set aside, sent or asked until the provider of its load is bound again.
   * `away`: a run of the worker, without the member.
   */
  private async takeUp(refund: Transfer, now: Date, away = false): Promise<Transfer> {
    const loadId = await refOf(this.d.db, 'transfer', loadOf(refund), this.d.provider);
    if (!loadId) return refund;
    const sent = refund.state === 'created' ? await this.setAside(refund, now, away) : refund;
    if (sent.state !== 'submitted') return sent;
    const t = await this.recordEnd(sent, now);
    if (t.state !== 'submitted') return t;
    const known = await refOf(this.d.db, 'refund', t.id, this.d.provider);
    if (known) {
      // A run that stopped after it kept the reference of a marked refund has not said so on the case yet.
      if (await paidByHand(this.d.db, t.id)) await this.tellFinance(t);
      return this.applyRefund(t, await this.readRefund(known), now);
    }
    if (await paidByHand(this.d.db, t.id)) return t;
    let answer: Refund;
    try {
      // The vendor refunds in the instrument's currency: for a converted load, that is the conversion's leg.
      answer = await this.d.port.refund({ loadId, amount: t.conversion?.received ?? t.amount }, t.idempotencyKey);
    } catch (e) {
      if (e instanceof FundingError && e.code === 'PROVIDER_UNAVAILABLE') throw unavailable();
      // T-2132: only a refund whose amount is aside can wait for finance; one without (made before T-2011) ends as any refusal ends it.
      if (e instanceof FundingError && e.code === 'UNSUPPORTED_METHOD' && (await this.journalsOf(t)).held) return this.leaveToFinance(t, now);
      if (e instanceof FundingError) return this.giveBack(t, e.code, e.message.slice(0, 200), now);
      throw e;
    }
    await linkRef(this.d.db, { entityType: 'refund', entityId: t.id, provider: this.d.provider, externalId: answer.refundId });
    // A refund the provider failed pays nobody, so there is nothing to check before paying by hand.
    if (answer.status !== 'failed') await this.tellFinance(t, { answer, now });
    return this.applyRefund(t, answer, now);
  }

  /**
   * T-2132: under the refund's row, while it is `submitted` with its set-aside in force and no reference at any provider, the mark and finance's case,
   * both or neither. A second run finds both and writes nothing. The case carries ids and amounts only.
   */
  private async leaveToFinance(t: Transfer, now: Date): Promise<Transfer> {
    return this.orAsItStands(t, () =>
      this.d.db.transaction(async (tx) => {
        await this.stillAt(t, 'submitted', (j) => !j.returned && !j.settled)(tx);
        // Read under the row: the provider told another run that it has this refund, so it is followed there and not paid by hand.
        if ((await tx.query(`select 1 from ops.external_ref where entity_type = 'refund' and entity_id = $1`, [t.id])).rows.length > 0) return t;
        await putMarker(tx, { kind: BY_HAND_MARKER, subjectId: t.id, value: loadOf(t) });
        const payload = { transferId: t.id, loadTransferId: loadOf(t), partyId: t.fromPartyId, amount: toWire(t.amount), sourceAmount: toWire(t.conversion?.received ?? t.amount) };
        await openCase(tx, { kind: BY_HAND_CASE, dedupeKey: byHandCaseKey(t.id), severity: 'high', payload, now });
        return t;
      }),
    );
  }

  /**
   * T-2132: the provider has a refund that may be marked, so finance's case, if there is one, says so before anything is paid by hand. Called after the
   * reference is kept, and under the refund's row: a mark under way is waited for, and one that comes later reads the reference and is not made.
   */
  private async tellFinance(t: Transfer, asked?: { answer: Refund; now: Date }): Promise<void> {
    await this.d.db.transaction(async (tx) => {
      await tx.query('select 1 from ops.transfer where id = $1 for update', [t.id]);
      await tx.query(`update ops.case set payload = payload || '{"providerHasRefund": true}'::jsonb where dedupe_key = $1`, [byHandCaseKey(t.id)]);
      // T-2133: finance ended it before this answer was kept. The settle below finds their journal under its own key, so the case says it here.
      if (!asked || !(await endedByHand(tx, t.id))) return;
      const payload = { reason: PROVIDER_AFTER_HAND, transferId: t.id, provider: this.d.provider, refundId: asked.answer.refundId, vendorStatus: asked.answer.status, amount: toWire(t.amount) };
      await openCase(tx, { kind: 'recon_break', dedupeKey: refundCaseKey(this.d.transfers.market, t.id, PROVIDER_AFTER_HAND), severity: 'high', payload, now: asked.now });
    });
  }

  // ---- ended by finance (T-2133) ----

  /**
   * The provider's references of a refund that is to be ended by hand, when none of them can still pay it: each is at the bound provider, which
   * reads `failed` now. A reference that reads otherwise, or cannot be read, is refused. It asks the provider, so no lock or transaction is held.
   */
  async byHandReferences(refundId: string): Promise<string[]> {
    const refs = (await this.d.db.query<{ provider: string; external_id: string }>(`select provider, external_id from ops.external_ref where entity_type = 'refund' and entity_id = $1`, [refundId])).rows;
    for (const ref of refs) {
      if (ref.provider !== this.d.provider) throw stillPayable();
      const read = await this.readRefund(ref.external_id).catch((e: unknown) => {
        if (e instanceof FundingError) throw stillPayable();
        throw e;
      });
      if (read.status !== 'failed') throw stillPayable();
    }
    return refs.map((r) => r.external_id);
  }

  /**
   * Under the lock of the refund's row, which it takes: the refund waits to be paid by hand, with its set-aside in force and neither paid nor
   * returned, and it has no reference but those `byHandReferences` read.
   */
  async requireByHand(tx: SqlClient, refund: Transfer, references: readonly string[]): Promise<void> {
    await this.stillAt(refund, 'submitted', (j) => j.held !== undefined && !j.settled && !j.returned)(tx);
    if (!(await paidByHand(tx, refund.id))) throw new DomainError('IDEMPOTENCY_CONFLICT', 'The refund does not wait to be paid by hand');
    const now = await tx.query<{ external_id: string }>(`select external_id from ops.external_ref where entity_type = 'refund' and entity_id = $1`, [refund.id]);
    if (now.rows.some((r) => !references.includes(r.external_id))) throw stillPayable();
  }

  /**
   * Finance paid the refund at the bank: the write of it, to run on the decision's transaction. It posts the refund's settle journal under its
   * own key, from the set-aside to the accounts of a refund at the provider, and settles the refund. The accounts are read here, before the
   * transaction. Lock order in the write: the refund's row, then the balance rows.
   */
  async payByHand(refund: Transfer, references: readonly string[], approvalId: string, now: Date): Promise<(tx: SqlClient) => Promise<void>> {
    const postings = await this.refundLegs(refund, 'pending');
    return async (tx) => {
      await this.requireByHand(tx, refund, references);
      const journal = await new PostgresLedger(inTransaction(tx)).post({
        idempotencyKey: refundSettleKey(refund.idempotencyKey),
        kind: REFUND_JOURNAL_KIND,
        transferId: refund.id,
        effectiveAt: now,
        postings,
        metadata: { closure: true, byHand: true, approvalId, ...conversionOf(refund) },
      });
      await new TransferService(inTransaction(tx), this.d.transfers.market).apply(refund.id, 'settle', now, { journalId: journal.id, reason: 'paid by hand' });
    };
  }

  /** Finance did not pay it: the write that gives the set-aside back to the wallet and ends the refund `failed`, on the decision's transaction. */
  async returnByHand(refund: Transfer, references: readonly string[], approvalId: string, now: Date): Promise<(tx: SqlClient) => Promise<void>> {
    const { minor, currency } = refund.amount;
    const wallet = await this.d.accounts.memberAccount(refund.fromPartyId!, 'wallet', currency);
    const pending = await this.d.accounts.memberAccount(refund.fromPartyId!, 'pending', currency);
    return async (tx) => {
      await this.requireByHand(tx, refund, references);
      // `requireByHand` passed: the set-aside is there and in force.
      const { held } = await this.journalsOf(refund, tx);
      await new PostgresLedger(inTransaction(tx)).post({
        idempotencyKey: `${holdKey(refund.idempotencyKey)}:reversal`,
        kind: 'reversal',
        reversesId: held!,
        transferId: refund.id,
        effectiveAt: now,
        postings: [
          { accountId: pending, currency, amountMinor: minor },
          { accountId: wallet, currency, amountMinor: -minor },
        ],
        metadata: { closure: true, byHand: true, approvalId, failureCode: NOT_PAID_CODE },
      });
      await new TransferService(inTransaction(tx), this.d.transfers.market).apply(refund.id, 'fail', now, { failureCode: NOT_PAID_CODE, reason: 'not paid by hand' });
    };
  }

  /**
   * The closing step after a refund that was paid by hand, with all its gates: a Close asked for before the member's latest account recovery
   * leaves the account open, and so does an account that was used since the payment was recorded. A second run of it posts nothing.
   */
  async closeByHand(refund: Transfer, now: Date): Promise<void> {
    await this.settle(refund.fromPartyId!, now, refund, false, true);
  }

  /**
   * T-2134: whether the member's account was used since this refund was settled: a posting on an account of theirs, or an event of a transfer
   * from or to them, that came after it and is not of a refund of their closure. Ordered by the ids of the settle's own posting and event.
   */
  private async usedSince(tx: SqlClient, refund: Transfer): Promise<boolean> {
    const r = await tx.query(
      `select 1 from ledger.account a join ledger.posting p on p.account_id = a.id join ledger.journal j on j.id = p.journal_id left join ops.transfer t on t.id = j.transfer_id
        where a.owner_party_id = $1 and coalesce(t.idempotency_key, '') not like $2
          and p.id > (select max(s.id) from ledger.posting s join ledger.journal sj on sj.id = s.journal_id where sj.idempotency_key = $3)
       union all
       select 1 from ops.transfer t join ops.transfer_event e on e.transfer_id = t.id
        where (t.from_party_id = $1 or t.to_party_id = $1) and t.idempotency_key not like $2 and e.id > (select max(id) from ops.transfer_event where transfer_id = $4)
       limit 1`,
      [refund.fromPartyId, `${closureRefundPrefix(refund.fromPartyId!)}%`, refundSettleKey(refund.idempotencyKey), refund.id],
    );
    return r.rows.length > 0;
  }

  private async readRefund(refundId: string): Promise<Refund> {
    try {
      return await this.d.port.getRefund(refundId);
    } catch (e) {
      throw e instanceof FundingError && e.code === 'PROVIDER_UNAVAILABLE' ? unavailable() : e;
    }
  }

  /**
   * The amount from the wallet to the member's `pending`, then `submitted`. A wallet that is short under its lock ends the refund `cancelled`, and so
   * does a load that does not stand at the submit.
   */
  private async setAside(t: Transfer, now: Date, away: boolean): Promise<Transfer> {
    const { minor, currency } = t.amount;
    const wallet = await this.d.accounts.memberAccount(t.fromPartyId!, 'wallet', currency);
    const pending = await this.d.accounts.memberAccount(t.fromPartyId!, 'pending', currency);
    return this.orAsItStands(t, async () => {
      try {
        await this.d.ledger.postNoOverdraft(
          {
            idempotencyKey: holdKey(t.idempotencyKey),
            kind: REFUND_HOLD_JOURNAL_KIND,
            transferId: t.id,
            effectiveAt: now,
            postings: [
              { accountId: wallet, currency, amountMinor: minor },
              { accountId: pending, currency, amountMinor: -minor },
            ],
            metadata: { closure: true },
          },
          this.stillAt(t, 'created'),
        );
      } catch (e) {
        if (!(e instanceof DomainError) || e.code !== 'INSUFFICIENT_FUNDS') throw e;
        // Another run may have set it aside since: then this refund goes on, and is not cancelled.
        return this.d.transfers.apply(t.id, 'cancel', now, { reason: 'the wallet does not hold the amount', guard: this.stillAt(t, 'created', (j) => !j.held) });
      }
      try {
        return await this.d.transfers.apply(t.id, 'submit', now, { reason: 'closure refund', guard: this.sendable(t, away) });
      } catch (e) {
        if (!(e instanceof LoadNotStanding)) throw e;
        return this.withdraw(t, now);
      }
    });
  }

  /** A refund that was never sent and will not be: its set-aside is returned, once, then it ends `cancelled`; one that another run set aside since stays. */
  private async withdraw(t: Transfer, now: Date, reason = 'the load is not settled with its journals in force', metadata: Record<string, unknown> = { loadNotStanding: true }): Promise<Transfer> {
    const { held, returned } = await this.journalsOf(t);
    if (held && !returned) await this.returnAside(t, held, 'created', metadata, now);
    return this.d.transfers.apply(t.id, 'cancel', now, { reason, guard: this.stillAt(t, 'created', (j) => !j.held || j.returned !== undefined) });
  }

  /**
   * The guard of the submit (`apply` holds the refund's row): a refund whose set-aside came back is not sent, and the load's row is locked and stands.
   * `away`, last: no recovery came since the refund was made, else it stays as it stands. A plain read, so the submit takes no user row.
   */
  private sendable(t: Transfer, away: boolean): (tx: SqlClient) => Promise<void> {
    return async (tx) => {
      if ((await this.journalsOf(t, tx)).returned) throw new LoadNotStanding();
      await this.loadStands(tx, loadOf(t));
      if (away && (await this.recoveredSince(tx, t))) throw new DomainError('IDEMPOTENCY_CONFLICT', 'The account was recovered since');
    };
  }

  /** The load, under the lock of its row: `settled`, and each journal posted for it in force. A correction takes the same row and looks for the refund. */
  private async loadStands(tx: SqlClient, loadId: string): Promise<void> {
    const state = (await tx.query<{ state: string }>('select state from ops.transfer where id = $1 for update', [loadId])).rows[0]?.state;
    if (state !== 'settled' || (await this.corrected([loadId], tx)).size > 0) throw new LoadNotStanding();
  }

  /** Those of these loads that have a journal out of force: one that was corrected, and not put back since. */
  private async corrected(loadIds: readonly string[], db: SqlClient = this.d.db): Promise<Set<string>> {
    const r = await db.query<{ id: string; load: string }>('select j.id, j.transfer_id as load from ledger.journal j join ledger.journal c on c.reverses_id = j.id where j.transfer_id = any($1::uuid[]) and j.reverses_id is null', [loadIds]);
    const out = new Set<string>();
    for (const j of r.rows) if (!(await inForce(db, j.id))) out.add(j.load);
    return out;
  }

  private async applyRefund(t: Transfer, refund: Refund, now: Date): Promise<Transfer> {
    if (t.state !== 'submitted') return t;
    switch (refund.status) {
      case 'pending':
        return t;
      case 'failed':
        return this.giveBack(t, refund.failureCode ?? 'REFUND_FAILED', 'vendor refused the refund', now);
      case 'succeeded': {
        // Submitted: a set-aside it has not got by now it never gets, so which account pays is known before the posting.
        const { held } = await this.journalsOf(t);
        return this.orAsItStands(t, async () => {
          const journal = await this.d.ledger.post(
            {
              idempotencyKey: refundSettleKey(t.idempotencyKey),
              kind: REFUND_JOURNAL_KIND,
              transferId: t.id,
              effectiveAt: now,
              postings: await this.refundLegs(t, held ? 'pending' : 'wallet'),
              metadata: {
                closure: true,
                provider: this.d.provider,
                refundId: refund.refundId,
                loadId: refund.loadId,
                ...conversionOf(t),
              },
            },
            this.stillAt(t, 'submitted', (j) => !j.returned),
          );
          return this.d.transfers.apply(t.id, 'settle', now, { journalId: journal.id });
        });
      }
    }
  }

  /** The vendor's no: the set-aside is returned, once, then the refund ends `failed`. The code is kept with the return, for a run that stops between. */
  private async giveBack(t: Transfer, failureCode: string, reason: string, now: Date): Promise<Transfer> {
    const { held, returned } = await this.journalsOf(t);
    return this.orAsItStands(t, async () => {
      if (held && !returned) await this.returnAside(t, held, 'submitted', { failureCode }, now);
      return this.d.transfers.apply(t.id, 'fail', now, { failureCode, reason, guard: this.stillAt(t, 'submitted', (j) => !j.settled) });
    });
  }

  /**
   * The set-aside from `pending` back to the wallet, posted while the refund is at `state`, its amount is neither paid nor returned, and it is not to
   * be paid by hand (T-2132), so a refusal that arrives late gives nothing back.
   */
  private async returnAside(t: Transfer, held: string, state: 'created' | 'submitted', metadata: Record<string, unknown>, now: Date): Promise<void> {
    const { minor, currency } = t.amount;
    const wallet = await this.d.accounts.memberAccount(t.fromPartyId!, 'wallet', currency);
    const pending = await this.d.accounts.memberAccount(t.fromPartyId!, 'pending', currency);
    await this.d.ledger.post(
      {
        idempotencyKey: `${holdKey(t.idempotencyKey)}:reversal`,
        kind: 'reversal',
        reversesId: held,
        transferId: t.id,
        effectiveAt: now,
        postings: [
          { accountId: pending, currency, amountMinor: minor },
          { accountId: wallet, currency, amountMinor: -minor },
        ],
        metadata,
      },
      async (tx) => {
        await this.stillAt(t, state, (j) => !j.settled && !j.returned)(tx);
        if (await paidByHand(tx, t.id)) throw new DomainError('IDEMPOTENCY_CONFLICT', 'The refund is to be paid by hand');
      },
    );
  }

  /** A submitted refund whose journal already says how it ended has only that to record: the vendor is not asked again. */
  private async recordEnd(t: Transfer, now: Date): Promise<Transfer> {
    const { settled, returned } = await this.journalsOf(t);
    if (settled) return this.orAsItStands(t, () => this.d.transfers.apply(t.id, 'settle', now, { journalId: settled }));
    if (returned) return this.giveBack(t, returned.failureCode ?? 'REFUND_FAILED', 'vendor refused the refund', now);
    return t;
  }

  /** What the refund's journals say: its set-aside, what returned it (`reverses_id`: under any key, T-1998) and its settle. */
  private async journalsOf(t: Transfer, db: Pick<SqlClient, 'query'> = this.d.db): Promise<RefundJournals> {
    const r = await db.query<{ held: string | null; returned: string | null; code: string | null; settled: string | null }>(
      `select h.id as held, r.id as returned, r.metadata->>'failureCode' as code, s.id as settled
         from (values (1)) one left join ledger.journal h on h.idempotency_key = $1 left join ledger.journal r on r.reverses_id = h.id left join ledger.journal s on s.idempotency_key = $2`,
      [holdKey(t.idempotencyKey), settleKey(t.idempotencyKey)],
    );
    const { held, returned, code, settled } = r.rows[0]!;
    return { ...(held ? { held } : {}), ...(returned ? { returned: code ? { failureCode: code } : {} } : {}), ...(settled ? { settled } : {}) };
  }

  /**
   * The guard of a refund's journals and ends, in their transaction: under the lock of the refund's row it is at `state`, and its journals pass. Lock
   * order: the refund's row (after the wallet's advisory lock in the set-aside), then the balance rows.
   */
  private stillAt(t: Transfer, state: Transfer['state'], passes: (j: RefundJournals) => boolean = () => true): (tx: SqlClient) => Promise<void> {
    return async (tx) => {
      const now = (await tx.query<{ state: string }>('select state from ops.transfer where id = $1 for update', [t.id])).rows[0]?.state;
      if (now !== state || !passes(await this.journalsOf(t, tx))) throw new DomainError('IDEMPOTENCY_CONFLICT', 'The refund has moved on');
    };
  }

  /** A step that finds the refund moved on by another run answers with the refund as it stands. */
  private async orAsItStands(t: Transfer, step: () => Promise<Transfer>): Promise<Transfer> {
    try {
      return await step();
    } catch (e) {
      if (!(e instanceof DomainError) || e.code !== 'IDEMPOTENCY_CONFLICT') throw e;
      return (await this.d.transfers.get(t.id))!;
    }
  }

  /**
   * The amount set aside (or, of a refund submitted before T-2011, the wallet) back to partner_settlement. Same currency: two legs. Converted: fx_position takes
   * the purse amount and pays partner_settlement the source amount in the instrument's currency. Fee income
   * keeps the load's markup (ADR-015), so after a whole refund the club's FX position holds exactly the
   * shekels (or dollars) the markup earned.
   */
  private async refundLegs(t: Transfer, paidFrom: 'pending' | 'wallet'): Promise<Posting[]> {
    const { minor, currency } = t.amount;
    const own = await this.d.accounts.memberAccount(t.fromPartyId!, paidFrom, currency);
    const c = t.conversion;
    if (!c) {
      const partner = await this.d.accounts.systemAccount('partner_settlement', currency);
      return [
        { accountId: own, currency, amountMinor: minor },
        { accountId: partner, currency, amountMinor: -minor },
      ];
    }
    const to = c.received.currency;
    return [
      { accountId: own, currency, amountMinor: minor },
      { accountId: await this.d.accounts.systemAccount('fx_position', currency), currency, amountMinor: -minor },
      { accountId: await this.d.accounts.systemAccount('fx_position', to), currency: to, amountMinor: c.received.minor },
      { accountId: await this.d.accounts.systemAccount('partner_settlement', to), currency: to, amountMinor: -c.received.minor },
    ];
  }

  /**
   * Closes when every purse is empty and nothing is pending; otherwise reports why not.
   *
   * The close is ONE transaction under its locks (T-1335, REQ-WAL-012). The bank gate (T-1332) and Zuz's own money check (T-1333) run first,
   * outside any transaction: the gate calls the bank port, and no port call is ever made while a lock is held. Then, in one transaction:
   *  0. (T-2120) The institution's admin lock, for a member who holds an admin seat, then the member's staff lock. Once the user row is held
   *     the seat is read again: the only active admin is left open and `blocked`, and a seat at an institution whose lock was not taken
   *     leaves the account open for the next Close.
   *  1. `select status from identity.user_account ... for update`. Already `closed`: another call closed it first; commit, then `mend()` what is
   *     missing (with an `account_closed` marker: each step under its own write-once marker; without one, a pre-T-1346 closure: the plain
   *     idempotent grants end, revoke and erase, no audit row) and answer the closed view. Nothing is written twice.
   *  2. Under the lock, re-read the member's enrolments and per-diem refs on `tx`. A ref the gate did not read as `closed` (opened since the bank
   *     read) blocks with `account_open`.
   *  3. Under the lock, `unresolvedPerDiemMoney(tx, ...)`. True blocks with `money_in_flight`.
   *  4. Otherwise the `account_closed` marker (T-1346), then `status = 'closed'` on `tx`.
   * A block writes NOTHING inside the transaction: it records what it found, commits, and only then, holding no lock, writes the case. If the
   * process dies in between, the member's next try blocks again and writes it. The end of the sessions and of a staff membership, the audit row, the end of the assistants' grants, the Apple revoke and the erasure also follow the commit.
   *
   * Lock order (every path takes its locks left to right):
   *  - a team change that removes or demotes an admin (`institutions/team.ts`, T-2120): the institution's admin lock, the person's
   *    `institution-staff:` advisory lock, the grant rows, the staff row, and the audit chain last. It takes no user row. An approval also
   *    locks the `org.staff` rows of its approvers and of the person, after the grant's row (`approvals/standing.ts`, T-2124).
   *  - account recovery (`auth/recovery.ts`): its `identity.otp_session` row, then `identity.user_account` `for update`, then that member's
   *    session and passkey rows, Apple and Google link, token and flow rows, the new `identity.social_revocation` row of each revoke (T-2169), the
   *    member's `agent.grant` rows (T-1991), the member's card-purchase rows of `agent.pending_intent` in id order (T-2126: the user row
   *    first, then the intents in id order), the new passkey row, and the member's device rows (T-2008). An approval and a card
   *    authorisation take one intent row alone and no user row, so they take turns with it.
   *  - a member's sign-out (`auth/tokens.ts`, T-1742): `identity.user_account` `for update`, then the device's session rows, then its device row.
   *  - the assistants' token endpoint (`oauth/token.ts`): the `agent.authorization_request` or `agent.refresh_token` row, then the `agent.grant` row.
   *    It takes no user row, and a recovery takes no request or token row, so the two cannot cross. A member's own revoke takes one grant row alone.
   *  - linking Apple or Google (`auth/social-link-handlers.ts`, T-1918): `identity.user_account` `for share`, the `identity.session` row `for
   *    share`, then the link and token rows and the new `ops.auth_event` row. Its removal is the same with the account row `for update`. The
   *    session refresh takes the account row and then the session row too, and what ends a session alone takes no other row, so no two cross.
   *    The one-time code is taken in a statement of its own before, and the provider is asked before or after, never inside.
   *    A link start clears stale flows on its own: the flow rows (`skip locked`), then the `identity.social_revocation` rows of their revokes, nothing else.
   *  - removing a passkey (`auth/member-passkeys.ts`, T-1744): `identity.user_account` `for update`, the member's passkey rows, then the session
   *    rows, the step-up rows of the member's other sessions, the one device row, the new `ops.auth_event` row (T-2008), and the audit chain last.
   *  - signing one device out (`auth/member-devices.ts`, T-1745): `identity.user_account` `for update`, the session rows of the device, its
   *    device row, and the audit chain last.
   *  - an unlink of a staff member (`admin/institutions.ts` `unlinkStaffSso`, T-1816, T-2110), two transactions: the party's link key (an
   *    advisory lock), its `org.staff_idp_link` row, then the audit chain; then the party's link key again, `identity.user_account` `for update`,
   *    a link row written since, the member's session rows, and the audit chain last. A sign-in through the link only reads that row, behind the
   *    user row it shares.
   *  - a staff link completion (`institutions/staff-sso.ts`, T-1131, T-2110): the subject's and the party's link keys in key order,
   *    `identity.user_account` `for share`, the `identity.session` row `for share`, then the invite's acceptance, the staff and link rows and the
   *    audit chain. It refuses a live link of the account or of the subject first, so it waits on no other link's row while it holds the chain.
   *  - a directory removal (`institutions/staff-deprovision.ts`, T-2110): the subject's link key in a transaction of its own, holding nothing
   *    else; then its `org.staff_idp_link` row, the `institution-staff:` advisory lock, the staff and open grant rows and the audit chain; then,
   *    after that commit, `identity.user_account` `for update` and the member's session rows.
   *  - a session issue, a session refresh, adding a device (`auth/tokens.ts`, `auth/passkeys.ts`) and an assistant approval
   *    (`oauth/consent.ts`): `identity.user_account` `for share` first, then the session, passkey and device rows, or the `agent.grant` row and
   *    then the authorization request (the approval also reads the session and the recovery hold). None of them takes the user row again in a stronger mode.
   *  - a step-up (`auth/step-up.ts`, T-2009): `identity.user_account` `for share`, the one passkey row, the session's own step-up row, and last the
   *    expired step-up rows of any session (`skip locked`, so it waits for none).
   *  - a push token set or cleared by its device (`auth/push-token.ts`, T-2009): `identity.user_account` `for share`, the member's device row, then
   *    the rows other members have for the same device id.
   *  - `decide` (ops queue): the `ops.case` row, then `org.member` `for update`.
   *  - a risk tier change (`p2p/risk-tier-change.ts`): `identity.user_account` `for update`, then the proposal's `ops.approval_request` row, then,
   *    for an approval, the `member-send-limit:` advisory lock of both send rails, and the audit chain last. It takes no balance row, and nothing
   *    that holds one of the later three takes the user row, so it takes turns with this closure, a recovery and a send.
   *  - `MemberAccountService.open`: `org.member` `for update`, then `identity.user_account` `for share`.
   *  - the per-diem leg claim: the advisory lock on the leg key, then `identity.user_account` `for share`.
   *  - this closure: the institution's admin lock (a member with an admin seat only), then the member's `institution-staff:` advisory lock
   *    (T-2120), then `identity.user_account` `for update`, then the member's admin row of `org.staff` `for share`, then the member's `ops.account_balance` rows `for share` in account-id order, and
   *    nothing after them (T-1345) but one write: the member's `account_closed` marker (T-1346), a key only this path writes, serialised by the
   *    user lock (T-1335's exception rule). The audit chain lock is never taken inside this transaction. It waits for nothing else, makes no port call and writes no case while holding them.
   *  - this closure after its commit (T-2121), two transactions of their own: the sessions, `identity.user_account` `for update` then the
   *    member's session rows; then the staff membership, the party's link key, its live `org.staff_idp_link` row, the `institution-staff:`
   *    advisory lock, the open grant rows, the staff row and the audit chain last (the order of a directory removal). No user row is held there.
   *  - a staff grant, its approval and an accepted invite (`admin/institutions.ts`, `institutions/team.ts`, T-2121): the `institution-staff:`
   *    lock, then a plain read of the account's status. A link completion accepts behind the account row it shares, and takes no such lock.
   *  - a ledger posting (`post`, `postNoOverdraft`, `reverse`): the advisory `wallet:{id}` locks of debited wallets (no-overdraft only), then a
   *    guard's row lock if any (an `ops.transfer` row), then the `ops.account_balance` rows in account-id order. The ledger core NEVER takes
   *    `identity.user_account` (a source guard in closure-balance-race.test.ts fails on it). A caller's guard may take it, but only `for share`
   *    and before the balance rows: T-1351 adds exactly that to the load credit journals (`load`, `load_hold`, `load_release`; load-closed.ts).
   *  - a refund of this closure (T-2011, T-2013), each step a transaction of its own: its create takes the row of the load it is of and inserts the
   *    refund; its set-aside takes the `wallet:{id}` advisory lock, the refund's `ops.transfer` row, then the balance rows; its settle and its
   *    return take the refund's row, then the balance rows; its submit takes the refund's row, then the load's; its cancel and its end the refund's
   *    row alone; its mark to be paid by hand (T-2132) takes the refund's row, then writes its marker and `ops.case` rows, and the note on that case
   *    that the provider has the refund takes the refund's row, then the case's. Its end by finance (T-2133, admin/closure-refunds.ts) is one
   *    transaction: the refund's row, the approval request's row (and its approvers' staff rows), the case's row, the balance rows, then the audit
   *    chain. None takes the user row, and none is open while the vendor is asked. The worker's turn (`follow`, T-2014) takes these same
   *    steps, then this closing; the case of a refund that stays under way (refund-follow.ts) takes the refund's row, then writes its `ops.case` row.
   *  - a payout's reversal (`payouts/service.ts` `end`, T-1925): its guard takes the payer's `identity.user_account` `for share`, then the payout's
   *    `ops.transfer` row, then the balance rows, so it reads `closed` and posts nothing, or this closure waits for it. Nothing that holds a payout's
   *    row takes the user row.
   *  - a ledger correction (`approvals/ledger-correction.ts`, T-1998) is such a posting: the `ops.transfer` row of the transfer its first journal
   *    belongs to, then the `card-hold:` advisory lock when that journal is a card hold's, then the balance rows. It takes no user row, and nothing
   *    that holds a card hold's lock waits for a transfer row. Ahead of these it takes the `wallet:{id}` locks of the wallets it takes from, and
   *    the second approval holds its `ops.approval_request` row before all of them (T-2150). Of a load it reads the refund too (T-2013), with no lock on it: whoever holds a
   *    load's row never waits for the row of a refund, so the submit of a refund, here and in load-closed.ts, may wait for the load's.
   *  - a load credit journal takes the member's `identity.user_account` `for share` (its guard), THEN the `ops.account_balance` rows in account-id
   *    order; this closure takes the user row `for update`, THEN the balance rows `for share` in account-id order. Both take the user row first, so
   *    they cannot cross. The debit side (`partner_settlement`) is a system account no closure locks. The three then lock
   *    the load's `ops.transfer` row (T-1460, T-1996), still before the balance rows; the reversals of `fail` lock it too, and no user row.
   * So of the rows the user row is taken first by the closure and by nobody after a balance row, and both sides take balance rows in account-id order, so
   * two of them cannot cross. A load credit journal may wait for its load's `ops.transfer` row while holding the user row `for share`; there is
   * still no cycle, because nothing that holds a load row waits on the user row, and a reversal takes the balance rows in the closure's order. The three journals
   * take the user row before the load row, never after it; the guard transactions that lock a load row (`failGuard`, `returnGuard`, `liveGuard`,
   * `refundGuard`) take no user row: `liveGuard` and `returnGuard` write only system-account balance rows (suspense, partner_settlement), which no
   * closure locks, and `failGuard` and `refundGuard` write none. Otherwise no
   * path waits for a lock while holding a balance row it is not about to release. Those are row locks. The two advisory locks of this closure
   * come before every row and use the `institution-staff:` prefix, so the T-1204 P8 table does not change.
   *
   * Step 1c (T-1925): then the member's payouts are read on `tx`, with no lock. One with no final state leaves the account open. An ending reverses
   * the payout's journals before it records the state, so one that reads ended here has its money in the purses already, which step 1b saw.
   *
   * Step 1b (T-1345): under the lock the purse balances are read on `tx`, then the balance rows are locked `for share` (a separate statement:
   * Postgres refuses a locking clause on the nullable side of an outer join) and read AGAIN, because a posting that had written a row but not
   * committed is waited for by the `for share`, and only a new statement sees what it committed. Any non-zero balance returns from the
   * transaction having written nothing; after the commit the answer is the one a non-empty purse gets outside it (HOLDS_OUTSTANDING, OVERDRAWN,
   * `refunding` when what stands in `pending` is the set-aside of a refund of this closure, or the `open` view, whose next Close press refunds it through `close()`). `ledger.account` is never locked (`club_app` has no UPDATE on it).
   * What the balance lock does NOT close: a balance row that does not exist yet cannot be locked, so a first posting in flight on it is not waited
   * for; and a load that settles AFTER this commit would credit the closed account. T-1349 refuses a new load, and T-1351's guard closes both
   * for loads: the credit journal takes the user row `for share`, so it either reads `closed` and posts nothing (the load is refused and refunded)
   * or holds the row until it commits, and this transaction's re-read then sees the credit and does not close.
   *
   * `followed` (T-2014) is the refund that the worker settled, or the oldest that the member's read found under way: a closing that is not the member's
   * Close. Under the user row, which a recovery takes before it writes its hold, a recovery since that refund was made leaves the account open, also
   * after its hold. `byWorker` is for the audit entry alone. `byHand` (T-2134): `followed` was paid by hand, and an account used since stays open.
   *
   * Why the pair is race-free: a start that reaches the bank holds `for share` on the member's row from before its bank call until the call's
   * outcome is written, and its leg row (or ref) is written before that. If it commits first, step 2 or 3 sees its ref or unended leg and blocks.
   * If this commit comes first, the start's `for share` read sees `closed` and refuses before any bank call (T-1336).
   */
  private async settle(partyId: string, now: Date, followed?: Transfer, byWorker = false, byHand = false): Promise<ClosureView> {
    const refunds = await this.refundTransfers(partyId);
    if (refunds.some(isOpen)) return this.view(partyId, 'refunding', now);
    const found = await this.balances(partyId);
    if (found.every((b) => b.balance === 0n)) {
      const read = await this.perDiemRead(partyId);
      if (read.block) return this.perDiemBlockedView(partyId, read.block, read.enrolmentIds, now);
      const known = new Set(read.refs.map(refKey));
      const outcome = await this.d.db.transaction(async (tx): Promise<'closed' | 'already' | 'left_open' | 'last_admin' | 'payout_open' | { block: PerDiemBlock } | { balances: PurseBalance[] }> => {
        // T-2120: both before the user row, the institution's first, as a team change takes them.
        const seat = await this.adminSeat(tx, partyId);
        if (seat) await lockInstitutionAdmins(tx, seat);
        await lockStaffPerson(tx, partyId);
        const locked = await tx.query<{ status: string }>(`select status::text as status from identity.user_account where party_id = $1 for update`, [partyId]);
        const row = locked.rows[0];
        if (!row) throw new DomainError('NOT_FOUND', 'Account not found');
        if (row.status === 'closed') return 'already';
        if (followed && (await this.recoveredSince(tx, followed))) return 'left_open';
        if (followed && byHand && (await this.usedSince(tx, followed))) return 'left_open';
        const held = await this.adminSeat(tx, partyId, ' for share');
        if (held && held !== seat) return 'left_open';
        if (held && !(await otherActiveAdmins(tx, held, partyId))) return 'last_admin';
        const balances = await this.lockedBalances(tx, partyId);
        if (balances.some((b) => b.balance !== 0n)) return { balances };
        // T-1925: a payout's money has left the purses before the bank has answered, so empty purses do not say it is over.
        if (await this.payoutOpen(partyId, tx)) return 'payout_open';
        const now2 = await this.perDiemRefs(partyId, tx);
        const late = now2.refs.filter((r) => !known.has(refKey(r)));
        if (late.length > 0) return { block: { why: 'account_open', enrolmentIds: [...new Set(late.map((r) => r.enrolmentId))] } };
        if (await unresolvedPerDiemMoney(tx, partyId, now2.enrolmentIds)) return { block: { why: 'money_in_flight', enrolmentIds: now2.enrolmentIds } };
        const unconfirmed = await this.unresolvedOpens(tx, now2.enrolmentIds);
        if (unconfirmed.length > 0) return { block: openUnconfirmed(unconfirmed) };
        // This is `identity.setUserStatus(partyId, 'closed')` inside the lock: the repository writes through the pool, and PGlite runs one
        // transaction at a time, so a pool write here would wait on this transaction forever.
        // T-1346: the durable record that this closure owes the audit row, the revoke and the erasure. A write-once row under the user lock, on a
        // key only this path can touch (serialised by the `for update` above); it commits with `closed` or not at all.
        await putMarker(tx, { kind: CLOSED_MARKER, subjectId: partyId, value: now.toISOString() });
        await tx.query(`update identity.user_account set status = 'closed' where party_id = $1`, [partyId]);
        return 'closed';
      });
      // ---- after the commit: no lock is held from here ----
      if (outcome === 'left_open') return this.view(partyId, 'open', now);
      if (outcome === 'last_admin') return this.blocked(partyId, 'LAST_INSTITUTION_ADMIN', now);
      if (outcome === 'payout_open') return this.blocked(partyId, 'HOLDS_OUTSTANDING', now);
      if (typeof outcome === 'object' && 'balances' in outcome) {
        // T-1345: a load settled between the read above and the lock. Nothing was written; the member presses Close again to have it refunded.
        return (await this.underWay(partyId, outcome.balances, now)) ?? this.view(partyId, 'open', now);
      }
      if (typeof outcome === 'object') return this.perDiemBlockedView(partyId, outcome.block, outcome.block.enrolmentIds, now);
      // Only now that the account is closed: a refund that failed above never reaches here, so it never revokes Apple access.
      const settled = refunds.filter((t) => t.state === 'settled').map((t) => t.id);
      if (outcome === 'closed') await this.afterClosed(partyId, settled, false, now, byWorker);
      else await this.mend(partyId, settled, now);
      return this.view(partyId, 'closed', now);
    }
    const lastFailed = refunds.filter((t) => t.state === 'failed').sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))[0];
    if (lastFailed && Date.parse(lastFailed.updatedAt) >= now.getTime() - 60_000) return this.blocked(partyId, 'REFUND_FAILED', now);
    const underWay = await this.underWay(partyId, found, now);
    if (underWay) return underWay;
    // A load can still take what is left (its refund was cancelled in this run): the next Close refunds it.
    for (const currency of CURRENCIES) if (leftToRefund(found, currency) > 0n && (await this.refundableLoads(partyId, currency)).length > 0) return this.view(partyId, 'open', now);
    return this.blocked(partyId, 'NO_REFUND_SOURCE', now);
  }

  /** T-2120: the institution where the member holds an active admin seat; a person has at most one staff row. */
  private async adminSeat(db: Pick<SqlClient, 'query'>, partyId: string, lock: '' | ' for share' = ''): Promise<string | undefined> {
    return (await db.query<{ institution_id: string }>(`select institution_id from org.staff where party_id = $1 and active and role = 'admin'${lock}`, [partyId])).rows[0]?.institution_id;
  }

  /** T-2120: whether the member is the only active admin of an institution. Takes no lock. */
  private async isLastAdmin(partyId: string): Promise<boolean> {
    const seat = await this.adminSeat(this.d.db, partyId);
    return seat !== undefined && !(await otherActiveAdmins(this.d.db, seat, partyId));
  }

  /** T-1925: a payout of the member's own money that is neither settled, failed nor cancelled (nor reversed). Takes no lock. */
  private async payoutOpen(partyId: string, db: Pick<SqlClient, 'query'> = this.d.db): Promise<boolean> {
    return (await db.query(`select 1 from ops.transfer where from_party_id = $1 and kind = 'payout' and not (state::text = any($2::text[])) limit 1`, [partyId, [...TERMINAL_STATES]])).rows.length > 0;
  }

  /** The answer of balances that are not empty: a hold or an overdraft blocks, a refund's set-aside is `refunding`. */
  private async underWay(partyId: string, balances: readonly PurseBalance[], now: Date): Promise<ClosureView | undefined> {
    const reason = blockedBy(balances);
    if (reason) return this.blocked(partyId, reason, now);
    return balances.some((b) => b.type === 'pending' && b.balance !== 0n) ? this.view(partyId, 'refunding', now) : undefined;
  }

  /**
   * The member's wallet and pending balances in one statement, each with the part of it that open closure refunds lay claim to (T-2011): of `pending`
   * their set-asides in force, of a wallet the amounts of those that have none and are not paid yet.
   */
  private async balances(partyId: string, db: Pick<SqlClient, 'query'> = this.d.db): Promise<PurseBalance[]> {
    const r = await db.query<{ id: string; type: 'wallet' | 'pending'; currency: Currency; balance: string; refunds: string }>(
      `select a.id, a.type::text as type, a.currency::text as currency, coalesce(b.balance_minor, 0)::text as balance, o.refunds::text as refunds
         from ledger.account a left join ops.account_balance b on b.account_id = a.id
         left join lateral (
           select coalesce(sum(t.amount_minor), 0) as refunds from ops.transfer t
            where t.from_party_id = $1 and t.kind = 'refund' and t.idempotency_key like $2 and t.state in ('created', 'submitted') and t.currency = a.currency
              and not exists (select 1 from ledger.journal s where s.idempotency_key = t.idempotency_key || $3)
              and (a.type = 'pending') = exists (select 1 from ledger.journal h where h.idempotency_key = t.idempotency_key || $4 and not exists (select 1 from ledger.journal r where r.reverses_id = h.id))
         ) o on true
        where a.owner_party_id = $1 and a.type in ('wallet', 'pending') order by a.id`,
      [partyId, `${closureRefundPrefix(partyId)}%`, settleKey(''), holdKey('')],
    );
    return r.rows.map((x) => ({ id: x.id, type: x.type, currency: x.currency, balance: BigInt(x.balance), refunds: BigInt(x.refunds) }));
  }

  /**
   * T-1345: the member's wallet and pending balances on `tx`, the rows locked `for share` in account-id order, then read again. Ledger balances
   * are credit-normal: a wallet balance below zero is money the member owns. A purse with no balance row reads zero and has nothing to lock.
   */
  private async lockedBalances(tx: SqlClient, partyId: string): Promise<PurseBalance[]> {
    const first = await this.balances(partyId, tx);
    await tx.query(`select account_id from ops.account_balance where account_id = any($1::uuid[]) order by account_id for share`, [first.map((b) => b.id)]);
    return this.balances(partyId, tx);
  }

  /** T-1332: the gate, then (only when it blocks) the case write and the blocked view. An outage throws PROVIDER_UNAVAILABLE and writes no case. */
  private async perDiemBlocked(partyId: string, now: Date): Promise<ClosureView | undefined> {
    const read = await this.perDiemRead(partyId);
    return read.block ? this.perDiemBlockedView(partyId, read.block, read.enrolmentIds, now) : undefined;
  }

  /** What the gate found: Zuz's own money first (T-1333, before any port call, so an outage cannot hide it), then the bank. Writes nothing. */
  private async perDiemRead(partyId: string): Promise<{ block: PerDiemBlock | undefined; enrolmentIds: string[]; refs: PerDiemRef[] }> {
    const { enrolmentIds, refs } = await this.perDiemRefs(partyId, this.d.db);
    let block: PerDiemBlock | undefined;
    if (await unresolvedPerDiemMoney(this.d.db, partyId, enrolmentIds)) block = { why: 'money_in_flight', enrolmentIds };
    else {
      // T-1337: an open attempt with no ref and no outcome is Zuz's own row too, read before the bank so an outage cannot hide it.
      const unconfirmed = await this.unresolvedOpens(this.d.db, enrolmentIds);
      block = unconfirmed.length > 0 ? openUnconfirmed(unconfirmed) : await this.perDiemGate(refs);
    }
    return { block, enrolmentIds, refs };
  }

  /** T-1337: the member's enrolments with an open attempt that is unresolved (no ref, no outcome), every such seq. Reads Zuz's own rows, takes no lock, calls no port. */
  private async unresolvedOpens(db: Pick<SqlClient, 'query'>, enrolmentIds: readonly string[]): Promise<OpenAttempt[]> {
    const found: OpenAttempt[] = [];
    for (const enrolmentId of enrolmentIds) {
      for (const seq of await unresolvedOpenAttempts(db, enrolmentId)) found.push({ enrolmentId, seq });
    }
    return found;
  }

  /** The reopenable case for a block, written on the pool and never inside the closure transaction, then the blocked view. */
  private async perDiemBlockedView(partyId: string, block: PerDiemBlock, enrolmentIds: readonly string[], now: Date): Promise<ClosureView> {
    await reopenableCase(this.d.db, { kind: PER_DIEM_CLOSURE_CASE, dedupeKey: perDiemClosureCaseKey(partyId), severity: 'medium', payload: { partyId, enrolmentIds: block.enrolmentIds.length > 0 ? block.enrolmentIds : enrolmentIds, why: block.why, ...(block.attempts ? { attempts: block.attempts } : {}) }, now });
    // A crash between the bank answer and the refs opened no case in `open`: the closure opens it, once per attempt (idempotent), but only for an
    // attempt old enough that no bank call can still land (T-1338): staff are told to ask the bank only once the case shows.
    for (const a of block.attempts ?? []) {
      const at = await openAttemptCreatedAt(this.d.db, a.enrolmentId, a.seq);
      if (at !== undefined && now.getTime() - at.getTime() <= OPEN_SETTLE_MS) continue;
      await openCase(this.d.db, { kind: PERDIEM_OPEN_UNCONFIRMED_CASE, dedupeKey: perDiemOpenUnconfirmedKey(a.enrolmentId, a.seq), severity: 'medium', payload: { enrolmentId: a.enrolmentId, seq: a.seq }, now });
    }
    return this.blocked(partyId, 'PER_DIEM_OPEN', now);
  }

  /** The member's enrolments (any status) and the per-diem account refs stored for them under any provider; owner-only refs are not accounts. */
  private async perDiemRefs(partyId: string, db: Pick<SqlClient, 'query'>): Promise<{ enrolmentIds: string[]; refs: PerDiemRef[] }> {
    const m = await db.query<{ id: string }>(`select id from org.member where member_party_id = $1 order by id`, [partyId]);
    const enrolmentIds = m.rows.map((r) => r.id);
    if (enrolmentIds.length === 0) return { enrolmentIds, refs: [] };
    const r = await db.query<{ entity_id: string; provider: string; external_id: string }>(`select entity_id, provider, external_id from ops.external_ref where entity_type = $1 and entity_id = any($2::uuid[]) order by entity_id, provider`, [PERDIEM_ACCOUNT_REF, enrolmentIds]);
    return { enrolmentIds, refs: r.rows.map((x) => ({ enrolmentId: x.entity_id, provider: x.provider, externalId: x.external_id })) };
  }

  /** The decision: undefined passes; a ref that reads other than `closed` (or cannot be read, fail secure) blocks. No refs, no port call. */
  private async perDiemGate(refs: readonly PerDiemRef[]): Promise<PerDiemBlock | undefined> {
    const bound = this.d.perDiem;
    const port = bound && isMemberAccountPort(bound.port) ? bound.port : undefined;
    const blocking: { enrolmentId: string; why: PerDiemBlockWhy }[] = [];
    for (const ref of refs) {
      if (!bound || !port || ref.provider !== bound.provider) {
        blocking.push({ enrolmentId: ref.enrolmentId, why: 'unreadable' });
        continue;
      }
      try {
        if ((await port.account(ref.externalId)).status !== 'closed') blocking.push({ enrolmentId: ref.enrolmentId, why: 'account_open' });
      } catch (e) {
        if (!(e instanceof MemberAccountError)) throw e;
        if (e.code === 'UNKNOWN_ACCOUNT') blocking.push({ enrolmentId: ref.enrolmentId, why: 'unknown_account' });
        else if (e.code === 'PROVIDER_UNAVAILABLE') throw new DomainError('PROVIDER_UNAVAILABLE', 'Per-diem accounts are unavailable right now. Please try again later.');
        else throw e;
      }
    }
    const first = blocking[0];
    return first ? { why: first.why, enrolmentIds: [...new Set(blocking.map((b) => b.enrolmentId))] } : undefined;
  }

  /**
   * T-1346: the steps a closure owes after its commit, each once (its own marker), in order: the sessions and then the staff membership (T-2121),
   * the audit row, the grants (T-1865), the revoke, the erasure.
   */
  private async afterClosed(partyId: string, refunds: readonly string[], recovered: boolean, now: Date, byWorker = false): Promise<void> {
    await endSessionsOnce(this.d, partyId, now);
    await endStaffOnce(this.d, partyId, now);
    await recordClosedOnce(this.d.db, this.d.audit, { partyId, refunds, recovered, byWorker }, now);
    await endGrantsOnce(this.d.db, partyId, now);
    await revokeOnce(this.d.revoker, this.d.db, partyId, now);
    await eraseOnce(this.d.erasure, this.d.flags, this.d.db, partyId, now);
  }

  /**
   * A closed member (another call closed it, or a retry): with an `account_closed` marker the steps run on their markers. Without one the
   * closure predates T-1346 and may already have its audit row, which `recordClosedOnce` cannot see (T-1350's backfill marks those): only the
   * idempotent grants end, revoke and erasure run, and no audit row or marker is written.
   */
  private async mend(partyId: string, refunds: readonly string[], now: Date): Promise<void> {
    if ((await getMarker(this.d.db, CLOSED_MARKER, partyId)) !== undefined) return this.afterClosed(partyId, refunds, true, now);
    await endGrantsFor(this.d.db, partyId, now);
    await this.d.revoker.revokeForClosure(partyId, now);
    await this.eraseIfOn(partyId, now);
  }

  /** T-1261: erases the closed member's contact data, once, while phase1.accountErasure is on. A failure surfaces; the retry path mends it. */
  private async eraseIfOn(partyId: string, now: Date): Promise<void> {
    if (!this.d.erasure || !this.d.flags || !(await this.d.flags.isOn(ERASURE_FLAG, { partyId }))) return;
    await this.d.erasure.eraseClosed(partyId, now);
  }

  private async blocked(partyId: string, reason: BlockedReason, now: Date): Promise<ClosureView> {
    return { ...(await this.view(partyId, 'blocked', now)), blockedReason: reason };
  }

  private async view(partyId: string, state: ClosureState, now: Date): Promise<ClosureView> {
    const purses = await this.d.accounts.purses(partyId);
    const refunds = await this.refundTransfers(partyId);
    return {
      state,
      balances: purses.map((p) => ({ currency: p.currency, available: toWire(p.available), holds: toWire(p.holds) })),
      refunds: refunds.map((t) => ({ id: t.id, amount: toWire(t.amount), state: t.state === 'settled' ? 'settled' : t.state === 'failed' ? 'failed' : 'pending', ...(t.failureCode ? { failureCode: t.failureCode } : {}) })),
      ...(state === 'closed' ? { closedAt: now.toISOString() } : {}),
    };
  }

  /**
   * The member's settled loads that credited this purse, newest first, with what each can still give back
   * in the purse's currency. A converted load credited `received_minor` in the purse and took `amount_minor`
   * from the instrument; its refunds so far, under every key of the load, are counted on both sides. A load is refunded once: only one whose
   * refunds were all cancelled, never sent, or ended by finance with the amount back in the wallet (T-2133), is refunded again, under its key
   * with the next number. A load with a journal out of force is left out
   * (T-2013): a correction gave its money back. So is one with a refund returned by hand that the provider may still pay (T-2134).
   */
  private async refundableLoads(partyId: string, currency: Currency): Promise<RefundableLoad[]> {
    const r = await this.d.db.query<{ id: string; amount_minor: string; currency: Currency; received_minor: string | null; fx_rate_id: string | null; fx_rate_version: number | null; fx_rate_scaled: string | null; refunded: string; refunded_source: string; tries: number; final: boolean }>(
      `select t.id, t.amount_minor::text, t.currency, t.received_minor::text, t.fx_rate_id, t.fx_rate_version, t.fx_rate_scaled::text,
              r.refunded::text, r.refunded_source::text, r.tries, r.final
         from ops.transfer t join ops.external_ref x on x.entity_type = 'transfer' and x.entity_id = t.id and x.provider = $4
         cross join lateral (
           select coalesce(sum(f.amount_minor) filter (where f.state not in ('failed', 'cancelled')), 0) as refunded,
                  coalesce(sum(coalesce(f.received_minor, f.amount_minor)) filter (where f.state not in ('failed', 'cancelled')), 0) as refunded_source,
                  count(*)::int as tries,
                  coalesce(bool_or(f.state <> 'cancelled' and not exists (select 1 from ledger.journal n where n.transfer_id = f.id and n.kind = 'reversal' and n.metadata->>'byHand' = 'true')), false) as final
             from ops.transfer f where f.from_party_id = $1 and f.kind = 'refund' and (f.idempotency_key = $3 || t.id or f.idempotency_key like $3 || t.id || ':%')
         ) r
        where t.kind = 'load' and t.to_party_id = $1 and coalesce(t.received_currency, t.currency) = $2 and t.state = 'settled'
        order by (select max(e.id) from ops.transfer_event e where e.transfer_id = t.id) desc`,
      [partyId, currency, closureRefundPrefix(partyId), this.d.provider],
    );
    const open = r.rows.filter((x) => !x.final);
    const corrected = await this.corrected(open.map((x) => x.id));
    const payable = await this.returnedStillPayable(partyId, open.map((x) => x.id));
    return open
      .filter((x) => !corrected.has(x.id) && !payable.has(x.id))
      .map((x): RefundableLoad => {
        const credited = BigInt(x.received_minor ?? x.amount_minor);
        const first = refundKey(partyId, x.id);
        const base = { transferId: x.id, nextKey: x.tries === 0 ? first : `${first}:${x.tries + 1}`, refundable: credited - BigInt(x.refunded) };
        if (x.received_minor === null || x.fx_rate_id === null || x.fx_rate_version === null || x.fx_rate_scaled === null) return base;
        return { ...base, converted: { credited, paid: money(BigInt(x.amount_minor), x.currency), paidRemaining: BigInt(x.amount_minor) - BigInt(x.refunded_source), rateId: x.fx_rate_id, rateVersion: x.fx_rate_version, rateScaled: BigInt(x.fx_rate_scaled) } };
      })
      .filter((l) => l.refundable > 0n);
  }

  /**
   * T-2134: those of these loads with a refund returned by hand that holds a provider reference not read as `failed`, such as one kept after
   * finance's approval by a call that was in flight. It asks the provider, so no lock or transaction is held.
   */
  private async returnedStillPayable(partyId: string, loadIds: readonly string[]): Promise<Set<string>> {
    const r = await this.d.db.query<{ id: string; key: string }>(
      `select f.id, f.idempotency_key as key from ops.transfer f where f.from_party_id = $1 and f.kind = 'refund' and f.idempotency_key like $2
          and exists (select 1 from ledger.journal n where n.transfer_id = f.id and n.kind = 'reversal' and n.metadata->>'byHand' = 'true')
          and exists (select 1 from ops.external_ref x where x.entity_type = 'refund' and x.entity_id = f.id)`,
      [partyId, `${closureRefundPrefix(partyId)}%`],
    );
    const out = new Set<string>();
    for (const refund of r.rows) {
      const load = loadOfRefund(refund.key);
      if (!loadIds.includes(load) || out.has(load)) continue;
      await this.byHandReferences(refund.id).catch((e: unknown) => {
        if (!(e instanceof DomainError) || e.code !== 'IDEMPOTENCY_CONFLICT') throw e;
        out.add(load);
      });
    }
    return out;
  }

  /** The member's closure refunds, without the cancelled ones: those were never sent. */
  private async refundTransfers(partyId: string): Promise<Transfer[]> {
    const r = await this.d.db.query<{ id: string }>(`select id from ops.transfer where kind = 'refund' and idempotency_key like $1 and state <> 'cancelled' order by created_at, id`, [`${closureRefundPrefix(partyId)}%`]);
    return this.d.transfers.getMany(r.rows.map((row) => row.id));
  }

  /** The vendor's refund id for each of these refund transfers that has one (ops.external_ref is unique per entity and provider). */
  private async vendorRefundsOf(transferIds: string[]): Promise<Map<string, string>> {
    const r = await this.d.db.query<{ entity_id: string; external_id: string }>(`select entity_id, external_id from ops.external_ref where entity_type = 'refund' and provider = $1 and entity_id = any($2::uuid[])`, [this.d.provider, transferIds]);
    return new Map(r.rows.map((x) => [x.entity_id, x.external_id]));
  }
}

/** A purse's cached ledger balance (credit-normal: the member's money is a negative wallet balance), as read under the closure's lock. */
interface PurseBalance {
  id: string;
  type: 'wallet' | 'pending';
  currency: Currency;
  balance: bigint;
  /** The part of it that open refunds of the closure lay claim to, positive. */
  refunds: bigint;
}

/** What the settle journal of a converted refund records of its rate; nothing for a plain one. */
const conversionOf = (t: Transfer): Record<string, unknown> => (t.conversion ? { fx_rate_version: t.conversion.rateVersion, fx_rate_id: t.conversion.rateId, fromPurse: toWire(t.amount), toSource: toWire(t.conversion.received) } : {});

/** What the wallet can still give to new refunds. */
const leftToRefund = (balances: readonly PurseBalance[], currency: Currency): bigint => balances.filter((b) => b.type === 'wallet' && b.currency === currency).reduce((n, b) => n - b.balance - b.refunds, 0n);
/** Money in `pending` that is not the set-aside of an open refund blocks the closure, and so does an overdrawn wallet. */
const blockedBy = (balances: readonly PurseBalance[]): BlockedReason | undefined =>
  balances.some((b) => b.type === 'pending' && -b.balance !== b.refunds) ? 'HOLDS_OUTSTANDING' : balances.some((b) => b.type === 'wallet' && b.balance > 0n) ? 'OVERDRAWN' : undefined;

/** What the journals of a refund say (T-2011): the ids of its set-aside and its settle, and the return of the set-aside with the vendor's code. */
interface RefundJournals {
  held?: string;
  returned?: { failureCode?: string };
  settled?: string;
}

interface RefundableLoad {
  transferId: string;
  /** The key of the load's next refund. */
  nextKey: string;
  /** What the load can still give back, in the purse's currency. */
  refundable: bigint;
  /** Set when the load converted into this purse: what it paid at the source, what of that is left, and the
   *  club rate it converted at (purse units per source unit × 1e6, before markup). */
  converted?: { credited: bigint; paid: Money; paidRemaining: bigint; rateId: string; rateVersion: number; rateScaled: bigint };
}

/**
 * The source's share of a refund from a converted load: the purse amount back at the load's club rate,
 * before markup (ADR-015: the club keeps the markup), rounded down and never more than the load has left
 * to give. The scaled rate recorded is the one this refund applied (source units per purse unit × 1e6).
 */
function backToSource(load: RefundableLoad, fromPurse: Money): TransferConversion {
  const c = load.converted!;
  const atClubRate = (fromPurse.minor * RATE_SCALE) / c.rateScaled;
  const source = atClubRate < c.paidRemaining ? atClubRate : c.paidRemaining;
  if (source <= 0n) throw new DomainError('VALIDATION_FAILED', 'The amount is too small to refund to the source');
  return { received: money(source, c.paid.currency), rateId: c.rateId, rateVersion: c.rateVersion, rateScaled: (source * 1_000_000n) / fromPurse.minor || 1n, markupBps: 0n };
}
