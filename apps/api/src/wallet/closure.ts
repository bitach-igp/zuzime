// Closure (T-0504, REQ-WAL-005): a member closes their account only once every purse is empty. What
// remains is returned to where it came from: refunds against the member's settled loads, newest first,
// through FundingPort.refund, each a transfer of kind 'refund' keyed `closure:{partyId}:{loadTransferId}`
// and journaled wallet → partner_settlement only when the vendor confirms. The account closes the moment
// the last purse reads zero (REQ-WAL-005): sessions no longer sign in, auto-reload is off, and the audit
// chain carries the closure. Money that has no load behind it (received by transfer) cannot be refunded
// here and waits on a payout (T-0510): the closure reports it as blocked rather than guessing.
// A load that converted into the other purse (T-0517) refunds to its source in the instrument currency at
// the load's own club rate (T-0521, ADR-014 decision 12), so neither side gains from a rate move between
// the load and the closure. The club keeps the load's markup (T-0523, ADR-015): the conversion was
// delivered, so what is left in the purse goes back at the rate before markup, rounded down, and never
// more than the load paid. No second markup is charged on the way back.
import { DomainError, money, toWire, type Currency, type Money, type Posting } from '@zuz/domain';
import { FundingError, isMemberAccountPort, MemberAccountError, RATE_SCALE, type FundingPort, type Refund } from '@zuz/ports';
import type { IdentityRepository } from '../auth/repository.ts';
import type { SocialTokenRevoker } from '../auth/social.ts';
import type { AuditService } from '../audit/service.ts';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { Database, SqlClient } from '../db.ts';
import { ERASURE_FLAG, type ErasureService } from '../identity/erasure.ts';
import type { AccountService } from '../ledger/accounts.ts';
import type { PostgresLedger } from '../ledger/post.ts';
import { PER_DIEM_NOTE, STORED_NOTE } from '../institutions/allowance/activities.ts';
import { linkRef } from '../ops/external-ref.ts';
import { getMarker, putMarker } from '../ops/workflow-marker.ts';
import { CLOSED_MARKER, endGrantsOnce, eraseOnce, recordClosedOnce, revokeOnce } from './closure-audit.ts';
import { endGrantsFor } from '../oauth/grants.ts';
import type { Transfer, TransferConversion, TransferService } from '../transfers/service.ts';
import { settleKey } from '../transfers/journal-keys.ts';
import { reopenableCase } from './load-cases.ts';
import { openCase } from '../ops/cases.ts';
import { OPEN_SETTLE_MS, openAttemptCreatedAt, PERDIEM_ACCOUNT_REF, PERDIEM_OPEN_UNCONFIRMED_CASE, perDiemOpenUnconfirmedKey, unresolvedOpenAttempts } from './member-accounts.ts';
import { RAIL_CASE, railCaseKey as creditRailCaseKey, STUCK_CASE as CREDIT_STUCK_CASE, stuckCaseKey as creditStuckCaseKey } from './per-diem-credit.ts';
import { NOTE_PREFIX, legKey, parseMoveNote, STUCK_CASE as MOVE_STUCK_CASE, stuckCaseKey as moveStuckCaseKey } from './per-diem-move.ts';
import { RESUME_BLOCKED_CASE, resumeBlockedKey } from './per-diem-move-resume.ts';

export const REFUND_JOURNAL_KIND = 'refund';
export type ClosureState = 'open' | 'refunding' | 'blocked' | 'closed';
export type BlockedReason = 'HOLDS_OUTSTANDING' | 'OVERDRAWN' | 'NO_REFUND_SOURCE' | 'REFUND_FAILED' | 'PER_DIEM_OPEN';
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
export const refundKey = (partyId: string, loadTransferId: string): string => `closure:${partyId}:${loadTransferId}`;
export const refundSettleKey = settleKey;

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
    const gated = await this.perDiemBlocked(partyId, now);
    if (gated) return gated;
    const purses = await this.d.accounts.purses(partyId);
    if (purses.some((p) => p.holds.minor !== 0n)) return this.blocked(partyId, 'HOLDS_OUTSTANDING', now);
    if (purses.some((p) => p.available.minor < 0n)) return this.blocked(partyId, 'OVERDRAWN', now);
    await this.d.db.query(`update ops.auto_reload set enabled = false, updated_at = $2 where party_id = $1 and enabled`, [partyId, now]);

    for (const purse of purses) {
      let remaining = purse.available.minor;
      for (const r of await this.refundTransfers(partyId, purse.currency)) if (r.state === 'submitted') remaining -= r.amount.minor;
      if (remaining <= 0n) continue;
      for (const load of await this.refundableLoads(partyId, purse.currency)) {
        if (remaining <= 0n) break;
        const amount = money(remaining < load.refundable ? remaining : load.refundable, purse.currency);
        const r = await this.refundAgainst(partyId, load, amount, now);
        if (r.state !== 'failed') remaining -= amount.minor;
      }
    }
    return this.settle(partyId, now);
  }

  /** GET /me/closure: where the closure stands; pending refunds are asked about at the vendor. */
  async status(partyId: string, now: Date): Promise<ClosureView> {
    const user = await this.d.identity.findUser(partyId);
    if (!user) throw new DomainError('NOT_FOUND', 'Account not found');
    if (user.status === 'closed') return this.view(partyId, 'closed', now);
    const pending = (await this.refundTransfers(partyId)).filter((t) => t.state === 'submitted');
    if (pending.length === 0) return this.view(partyId, 'open', now);
    // One query for every pending refund's vendor id; the vendor reads and applyRefund still run one at a time, in refund order.
    const refundIds = await this.vendorRefundsOf(pending.map((t) => t.id));
    for (const t of pending) {
      const refundId = refundIds.get(t.id);
      if (refundId) await this.applyRefund(t, await this.d.port.getRefund(refundId), now);
    }
    return this.settle(partyId, now);
  }

  // ---- the pieces ----

  private async refundAgainst(partyId: string, load: RefundableLoad, amount: Money, now: Date): Promise<Transfer> {
    const key = refundKey(partyId, load.transferId);
    let t = await this.d.transfers.byKey(key);
    if (t && t.state !== 'created' && t.state !== 'submitted') return t;
    t ??= await this.d.transfers.create({ idempotencyKey: key, kind: 'refund', fromPartyId: partyId, amount, ...(load.converted ? { conversion: backToSource(load, amount) } : {}) }, now);
    if (t.state === 'created') t = await this.d.transfers.apply(t.id, 'submit', now, { reason: 'closure refund' });
    let refund: Refund;
    try {
      // The vendor refunds in the instrument's currency: for a converted load, that is the conversion's leg.
      refund = await this.d.port.refund({ loadId: load.vendorLoadId, amount: t.conversion?.received ?? t.amount }, key);
    } catch (e) {
      if (e instanceof FundingError && e.code === 'PROVIDER_UNAVAILABLE') throw new DomainError('PROVIDER_UNAVAILABLE', 'Funding is temporarily unavailable; try again');
      if (e instanceof FundingError) return this.d.transfers.apply(t.id, 'fail', now, { failureCode: e.code, reason: e.message.slice(0, 200) });
      throw e;
    }
    await linkRef(this.d.db, { entityType: 'refund', entityId: t.id, provider: this.d.provider, externalId: refund.refundId });
    return this.applyRefund(t, refund, now);
  }

  private async applyRefund(t: Transfer, refund: Refund, now: Date): Promise<Transfer> {
    if (t.state !== 'submitted') return t;
    switch (refund.status) {
      case 'pending':
        return t;
      case 'failed':
        return this.d.transfers.apply(t.id, 'fail', now, { failureCode: refund.failureCode ?? 'REFUND_FAILED', reason: 'vendor refused the refund' });
      case 'succeeded': {
        const journal = await this.d.ledger.post({
          idempotencyKey: refundSettleKey(t.idempotencyKey),
          kind: REFUND_JOURNAL_KIND,
          transferId: t.id,
          effectiveAt: now,
          postings: await this.refundLegs(t),
          metadata: {
            closure: true,
            provider: this.d.provider,
            refundId: refund.refundId,
            loadId: refund.loadId,
            ...(t.conversion ? { fx_rate_version: t.conversion.rateVersion, fx_rate_id: t.conversion.rateId, fromPurse: toWire(t.amount), toSource: toWire(t.conversion.received) } : {}),
          },
        });
        return this.d.transfers.apply(t.id, 'settle', now, { journalId: journal.id });
      }
    }
  }

  /**
   * The member's purse back to partner_settlement. Same currency: two legs. Converted: fx_position takes
   * the purse amount and pays partner_settlement the source amount in the instrument's currency. Fee income
   * keeps the load's markup (ADR-015), so after a whole refund the club's FX position holds exactly the
   * shekels (or dollars) the markup earned.
   */
  private async refundLegs(t: Transfer): Promise<Posting[]> {
    const { minor, currency } = t.amount;
    const wallet = await this.d.accounts.memberAccount(t.fromPartyId!, 'wallet', currency);
    const c = t.conversion;
    if (!c) {
      const partner = await this.d.accounts.systemAccount('partner_settlement', currency);
      return [
        { accountId: wallet, currency, amountMinor: minor },
        { accountId: partner, currency, amountMinor: -minor },
      ];
    }
    const to = c.received.currency;
    return [
      { accountId: wallet, currency, amountMinor: minor },
      { accountId: await this.d.accounts.systemAccount('fx_position', currency), currency, amountMinor: -minor },
      { accountId: await this.d.accounts.systemAccount('fx_position', to), currency: to, amountMinor: c.received.minor },
      { accountId: await this.d.accounts.systemAccount('partner_settlement', to), currency: to, amountMinor: -c.received.minor },
    ];
  }

  /**
   * Closes when every purse is empty and nothing is pending; otherwise reports why not.
   *
   * The close is ONE transaction under a row lock (T-1335, REQ-WAL-012). The bank gate (T-1332) and Zuz's own money check (T-1333) run first,
   * outside any transaction: the gate calls the bank port, and no port call is ever made while a lock is held. Then, in one transaction:
   *  1. `select status from identity.user_account ... for update`. Already `closed`: another call closed it first; commit, then `mend()` what is
   *     missing (with an `account_closed` marker: each step under its own write-once marker; without one, a pre-T-1346 closure: the plain
   *     idempotent grants end, revoke and erase, no audit row) and answer the closed view. Nothing is written twice.
   *  2. Under the lock, re-read the member's enrolments and per-diem refs on `tx`. A ref the gate did not read as `closed` (opened since the bank
   *     read) blocks with `account_open`.
   *  3. Under the lock, `unresolvedPerDiemMoney(tx, ...)`. True blocks with `money_in_flight`.
   *  4. Otherwise the `account_closed` marker (T-1346), then `status = 'closed'` on `tx`.
   * A block writes NOTHING inside the transaction: it records what it found, commits, and only then, holding no lock, writes the case. If the
   * process dies in between, the member's next try blocks again and writes it. The audit row, the end of the assistants' grants, the Apple revoke and the erasure also follow the commit.
   *
   * Lock order (every path takes its locks left to right):
   *  - account recovery (`auth/recovery.ts`): its `identity.otp_session` row, then `identity.user_account` `for update`, then that member's
   *    session and passkey rows, Apple and Google link, token and flow rows, the new `ops.case` row of each revoke (T-1917), the
   *    member's `agent.grant` rows (T-1991), and the new passkey and device rows.
   *  - a member's sign-out (`auth/tokens.ts`, T-1742): `identity.user_account` `for update`, then the device's session rows, then its device row.
   *  - the assistants' token endpoint (`oauth/token.ts`): the `agent.authorization_request` or `agent.refresh_token` row, then the `agent.grant` row.
   *    It takes no user row, and a recovery takes no request or token row, so the two cannot cross. A member's own revoke takes one grant row alone.
   *  - linking Apple or Google (`auth/social-link-handlers.ts`, T-1918): `identity.user_account` `for share`, the `identity.session` row `for
   *    share`, then the link and token rows and the new `ops.auth_event` row. Its removal is the same with the account row `for update`. The
   *    session refresh takes the account row and then the session row too, and what ends a session alone takes no other row, so no two cross.
   *    The one-time code is taken in a statement of its own before, and the provider is asked before or after, never inside.
   *    A link start clears stale flows on its own: the flow rows (`skip locked`), then the `ops.case` rows of their revokes, nothing else.
   *  - removing a passkey (`auth/member-passkeys.ts`, T-1744): `identity.user_account` `for update`, the member's passkey rows, then the session
   *    rows, the step-up rows of the member's other sessions, the one device row, and the audit chain last.
   *  - signing one device out (`auth/member-devices.ts`, T-1745): `identity.user_account` `for update`, the session rows of the device, its
   *    device row, and the audit chain last.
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
   *  - this closure: `identity.user_account` `for update`, then the member's `ops.account_balance` rows `for share` in account-id order, and
   *    nothing after them (T-1345) but one write: the member's `account_closed` marker (T-1346), a key only this path writes, serialised by the
   *    user lock (T-1335's exception rule). The audit chain lock is never taken inside this transaction. It waits for nothing else, makes no port call and writes no case while holding them.
   *  - a ledger posting (`post`, `postNoOverdraft`, `reverse`): the advisory `wallet:{id}` locks of debited wallets (no-overdraft only), then a
   *    guard's row lock if any (an `ops.transfer` row), then the `ops.account_balance` rows in account-id order. The ledger core NEVER takes
   *    `identity.user_account` (a source guard in closure-balance-race.test.ts fails on it). A caller's guard may take it, but only `for share`
   *    and before the balance rows: T-1351 adds exactly that to the load credit journals (`load`, `load_hold`, `load_release`; load-closed.ts).
   *  - a ledger correction (`approvals/ledger-correction.ts`, T-1998) is such a posting: the `ops.transfer` row of the transfer its first journal
   *    belongs to, then the `card-hold:` advisory lock when that journal is a card hold's, then the balance rows. It takes no user row, and nothing
   *    that holds a card hold's lock waits for a transfer row.
   *  - a load credit journal takes the member's `identity.user_account` `for share` (its guard), THEN the `ops.account_balance` rows in account-id
   *    order; this closure takes the user row `for update`, THEN the balance rows `for share` in account-id order. Both take the user row first, so
   *    they cannot cross. The debit side (`partner_settlement`) is a system account no closure locks. The three then lock
   *    the load's `ops.transfer` row (T-1460, T-1996), still before the balance rows; the reversals of `fail` lock it too, and no user row.
   * So the user row is taken first by the closure and by nobody after a balance row, and both sides take balance rows in account-id order, so
   * two of them cannot cross. A load credit journal may wait for its load's `ops.transfer` row while holding the user row `for share`; there is
   * still no cycle, because nothing that holds a load row waits on the user row, and a reversal takes the balance rows in the closure's order. The three journals
   * take the user row before the load row, never after it; the guard transactions that lock a load row (`failGuard`, `returnGuard`, `liveGuard`,
   * `refundGuard`) take no user row: `liveGuard` and `returnGuard` write only system-account balance rows (suspense, partner_settlement), which no
   * closure locks, and `failGuard` and `refundGuard` write none. Otherwise no
   * path waits for a lock while holding a balance row it is not about to release. They are row locks, not advisory locks, so the T-1204 P8 table does not change.
   *
   * Step 1b (T-1345): under the lock the purse balances are read on `tx`, then the balance rows are locked `for share` (a separate statement:
   * Postgres refuses a locking clause on the nullable side of an outer join) and read AGAIN, because a posting that had written a row but not
   * committed is waited for by the `for share`, and only a new statement sees what it committed. Any non-zero balance returns from the
   * transaction having written nothing; after the commit the answer is the one a non-empty purse gets outside it (HOLDS_OUTSTANDING, OVERDRAWN,
   * or the `open` view, whose next Close press refunds it through `close()`). `ledger.account` is never locked (`club_app` has no UPDATE on it).
   * What the balance lock does NOT close: a balance row that does not exist yet cannot be locked, so a first posting in flight on it is not waited
   * for; and a load that settles AFTER this commit would credit the closed account. T-1349 refuses a new load, and T-1351's guard closes both
   * for loads: the credit journal takes the user row `for share`, so it either reads `closed` and posts nothing (the load is refused and refunded)
   * or holds the row until it commits, and this transaction's re-read then sees the credit and does not close.
   *
   * Why the pair is race-free: a start that reaches the bank holds `for share` on the member's row from before its bank call until the call's
   * outcome is written, and its leg row (or ref) is written before that. If it commits first, step 2 or 3 sees its ref or unended leg and blocks.
   * If this commit comes first, the start's `for share` read sees `closed` and refuses before any bank call (T-1336).
   */
  private async settle(partyId: string, now: Date): Promise<ClosureView> {
    const purses = await this.d.accounts.purses(partyId);
    const refunds = await this.refundTransfers(partyId);
    if (refunds.some((t) => t.state === 'submitted')) return this.view(partyId, 'refunding', now);
    if (purses.every((p) => p.available.minor === 0n && p.holds.minor === 0n)) {
      const read = await this.perDiemRead(partyId);
      if (read.block) return this.perDiemBlockedView(partyId, read.block, read.enrolmentIds, now);
      const known = new Set(read.refs.map(refKey));
      const outcome = await this.d.db.transaction(async (tx): Promise<'closed' | 'already' | { block: PerDiemBlock } | { balances: PurseBalance[] }> => {
        const locked = await tx.query<{ status: string }>(`select status::text as status from identity.user_account where party_id = $1 for update`, [partyId]);
        const row = locked.rows[0];
        if (!row) throw new DomainError('NOT_FOUND', 'Account not found');
        if (row.status === 'closed') return 'already';
        const balances = await this.lockedBalances(tx, partyId);
        if (balances.some((b) => b.balance !== 0n)) return { balances };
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
      if (typeof outcome === 'object' && 'balances' in outcome) {
        // T-1345: a load settled between the read above and the lock. Nothing was written; the member presses Close again to have it refunded.
        const holds = outcome.balances.some((b) => b.type === 'pending' && b.balance !== 0n);
        if (holds) return this.blocked(partyId, 'HOLDS_OUTSTANDING', now);
        if (outcome.balances.some((b) => b.type === 'wallet' && b.balance > 0n)) return this.blocked(partyId, 'OVERDRAWN', now);
        return this.view(partyId, 'open', now);
      }
      if (typeof outcome === 'object') return this.perDiemBlockedView(partyId, outcome.block, outcome.block.enrolmentIds, now);
      // Only now that the account is closed: a refund that failed above never reaches here, so it never revokes Apple access.
      const settled = refunds.filter((t) => t.state === 'settled').map((t) => t.id);
      if (outcome === 'closed') await this.afterClosed(partyId, settled, false, now);
      else await this.mend(partyId, settled, now);
      return this.view(partyId, 'closed', now);
    }
    const lastFailed = refunds.filter((t) => t.state === 'failed').sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))[0];
    return this.blocked(partyId, lastFailed && Date.parse(lastFailed.updatedAt) >= now.getTime() - 60_000 ? 'REFUND_FAILED' : 'NO_REFUND_SOURCE', now);
  }

  /**
   * T-1345: the member's wallet and pending balances on `tx`, the rows locked `for share` in account-id order, then read again. Ledger balances
   * are credit-normal: a wallet balance below zero is money the member owns. A purse with no balance row reads zero and has nothing to lock.
   */
  private async lockedBalances(tx: SqlClient, partyId: string): Promise<PurseBalance[]> {
    const read = async (): Promise<PurseBalance[]> => {
      const r = await tx.query<{ id: string; type: 'wallet' | 'pending'; currency: string; balance: string }>(
        `select a.id, a.type::text as type, a.currency::text as currency, coalesce(b.balance_minor, 0)::text as balance from ledger.account a left join ops.account_balance b on b.account_id = a.id where a.owner_party_id = $1 and a.type in ('wallet', 'pending') order by a.id`,
        [partyId],
      );
      return r.rows.map((x) => ({ id: x.id, type: x.type, currency: x.currency, balance: BigInt(x.balance) }));
    };
    const first = await read();
    if (first.length === 0) return first;
    await tx.query(`select account_id from ops.account_balance where account_id = any($1::uuid[]) order by account_id for share`, [first.map((b) => b.id)]);
    return read();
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

  /** T-1346: the four steps a closure owes after its commit, each once (its own marker), in order: the audit row, the grants (T-1865), the revoke, the erasure. */
  private async afterClosed(partyId: string, refunds: readonly string[], recovered: boolean, now: Date): Promise<void> {
    await recordClosedOnce(this.d.db, this.d.audit, { partyId, refunds, recovered }, now);
    await endGrantsOnce(this.d.db, partyId, now);
    await revokeOnce(this.d.revoker, this.d.db, partyId, now);
    await eraseOnce(this.d.erasure, this.d.flags, this.d.db, partyId, now);
  }

  /**
   * A closed member (another call closed it, or a retry): with an `account_closed` marker the four steps run on their markers. Without one the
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
   * from the instrument; its refunds so far are counted on both sides.
   */
  private async refundableLoads(partyId: string, currency: Currency): Promise<RefundableLoad[]> {
    const r = await this.d.db.query<{ id: string; amount_minor: string; currency: Currency; received_minor: string | null; fx_rate_id: string | null; fx_rate_version: number | null; fx_rate_scaled: string | null; external_id: string; refunded: string; refunded_source: string }>(
      `select t.id, t.amount_minor::text, t.currency, t.received_minor::text, t.fx_rate_id, t.fx_rate_version, t.fx_rate_scaled::text, x.external_id,
              coalesce((select sum(r.amount_minor) from ops.transfer r where r.kind = 'refund' and r.idempotency_key = $3 || t.id and r.state <> 'failed'), 0)::text as refunded,
              coalesce((select sum(coalesce(r.received_minor, r.amount_minor)) from ops.transfer r where r.kind = 'refund' and r.idempotency_key = $3 || t.id and r.state <> 'failed'), 0)::text as refunded_source
         from ops.transfer t join ops.external_ref x on x.entity_type = 'transfer' and x.entity_id = t.id and x.provider = $4
        where t.kind = 'load' and t.to_party_id = $1 and coalesce(t.received_currency, t.currency) = $2 and t.state = 'settled'
        order by (select max(e.id) from ops.transfer_event e where e.transfer_id = t.id) desc`,
      [partyId, currency, `closure:${partyId}:`, this.d.provider],
    );
    return r.rows
      .map((x): RefundableLoad => {
        const credited = BigInt(x.received_minor ?? x.amount_minor);
        const base = { transferId: x.id, vendorLoadId: x.external_id, refundable: credited - BigInt(x.refunded) };
        if (x.received_minor === null || x.fx_rate_id === null || x.fx_rate_version === null || x.fx_rate_scaled === null) return base;
        return { ...base, converted: { credited, paid: money(BigInt(x.amount_minor), x.currency), paidRemaining: BigInt(x.amount_minor) - BigInt(x.refunded_source), rateId: x.fx_rate_id, rateVersion: x.fx_rate_version, rateScaled: BigInt(x.fx_rate_scaled) } };
      })
      .filter((l) => l.refundable > 0n);
  }

  private async refundTransfers(partyId: string, currency?: Currency): Promise<Transfer[]> {
    const r = await this.d.db.query<{ id: string }>(`select id from ops.transfer where kind = 'refund' and idempotency_key like $1 ${currency ? 'and currency = $2' : ''} order by created_at, id`, currency ? [`closure:${partyId}:%`, currency] : [`closure:${partyId}:%`]);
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
  currency: string;
  balance: bigint;
}

interface RefundableLoad {
  transferId: string;
  vendorLoadId: string;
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
