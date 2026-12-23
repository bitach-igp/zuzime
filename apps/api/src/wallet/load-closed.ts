// No load settles into a closed member's purse (T-1351, REQ-WAL-005, REQ-WAL-002, REQ-WAL-012). T-1349 stops a new load for a closed member;
// this stops one created before the closure from settling after it. `LoadService` calls into here from `settle`, `hold` and `release`:
//
//  - the plain read (`isClosedLoad`), before the vendor credit, so no credit is made for a closed member;
//  - the `for share` guard (`closedGuard`) on the three credit journals, which orders the posting against the closure's `for update`;
//  - `refuseClosed`, which takes one of three branches (the vendor may already have credited; the vendor holds the money; refund).
//
// Why the guard is `for share` and not a plain read plus a re-check: a re-check is still a read. Between it and the posting's commit the closure
// can commit, and T-1345's balance-row lock cannot see a posting to a purse with no balance row yet, nor one that has not written its row when the
// closure reads. `for share` on the user row orders the posting against the closure's `for update` on that same row whatever the balance rows
// hold: if the closure committed first, the guard reads `closed` and nothing is posted; if the guard holds the row first, the closure waits until
// the posting commits and T-1345's re-read then sees the credit and does not close. The plain read stays as the early exit that keeps a closed
// member from a vendor credit. The lock lasts only for the posting transaction, which makes no vendor call.
//
// The three journals also lock the load's own `ops.transfer` row `for update`, after this guard and before the balance rows (T-1460, T-1996:
// `settle`, `hold` and `release` in loads.ts; the reversals of a failure lock it too, with no user row), so an expiry of a lapsed hosted page and a
// late settle or hold take turns on that row; `raceLost` opens `load_paid_after_expiry` when a closed member's late payment finds the row failed
// `PAGE_EXPIRED`.
//
// Lock order of the closed-load refund and a vendor return (T-1396): a transaction that locks both rows takes the REFUND transfer's row first
// (`TransferService.apply`'s own `for update`), THEN the LOAD transfer's row (the guard). `refundGuard` on the create locks the load row and inserts
// a refund row nobody else can lock yet; `liveGuard`, `returnGuard`, `failGuard` and `refundOpenGuard` each lock one row. No transaction takes the
// load row and then an existing refund row, so these cannot deadlock. The vendor is asked to refund only after a `submit` under `sendGate` (or, for a
// refund already `submitted` with no vendor ref, `noRefGate`) has committed while the load row was locked and found live; a return that finds the
// refund still `created` cancels it under the same lock (`cancelUnsent`), so a payer is not refunded after the vendor reported the money returned.
//
// The refund and a vendor credit exclude each other (T-1999): the attempt of a credit is recorded under the load row's lock and only while no `:closed`
// journal exists (T-1996), and that journal is posted under the same lock. The refusal therefore reads every attempt after its booking, when no new one
// can begin. `after_credit` is decided under that lock too, by its case, and a refund is created and sent only while no such case exists.
//
// A refund whose load ended first (T-2014) is followed by the worker (`followClosedRefund`, called from refund-follow.ts): one still `created` was never
// sent and is cancelled; one `submitted` with no reference is asked for again under its key after `endedGate`, which takes the same two rows in the same
// order. An ended load stays ended, so what the gate read still holds when the vendor answers.
//
// The ledger shows the partner holding the payer's money from the moment the vendor takes it: a refused load is booked `partner_settlement` to the
// system `suspense` account on the LOAD (`{workflowId}:closed`, never `settleKey`: a later replay of `settle` would find it and settle the load),
// and the vendor's confirmed refund books it back on the REFUND transfer (`{key}:settle`, which T-1352's poll posts by the same key). Recon matches
// the partner's charge to the first and the partner's refund to the second, and an amount not refunded stays visible in `suspense`.
import { DomainError, type Posting } from '@zuz/domain';
import { FundingError, type FundingPort, type Refund } from '@zuz/ports';
import type { Database, SqlClient } from '../db.ts';
import type { AccountService } from '../ledger/accounts.ts';
import type { PostgresLedger } from '../ledger/post.ts';
import { openCase } from '../ops/cases.ts';
import { linkRef, refOf } from '../ops/external-ref.ts';
import { settleKey } from '../transfers/journal-keys.ts';
import type { Transfer, TransferService } from '../transfers/service.ts';
import { ENDED_UNPAID, openLateCase, reopenableCase } from './load-cases.ts';
import { CLOSED_REFUND_PREFIX, closedRefundKey } from './load-refunds.ts';
import { anyClosed, MEMBER_CLOSED, noneClosed } from './member-closed.ts';

/** The suspense journal of a refused load, on the load transfer. Not `settleKey`: a replay of `settle` must never find it and settle the load. */
export const closedKey = (workflowId: string): string => `${workflowId}:closed`;
export { closedRefundKey };
export const CLOSED_JOURNAL_KIND = 'load_member_closed';
export const CLOSED_CASE = 'load_member_closed';
export const CLOSED_REFUND_FAILED_CASE = 'load_member_closed_refund_failed';
/** A vendor return that reached a load whose closed-load refund had already started: nothing is reversed, people decide (not `load_returned_after_release`: no wallet was credited). */
export const CLOSED_RETURNED_CASE = 'load_member_closed_returned';
export const closedReturnedCaseKey = (transferId: string): string => `load-member-closed-returned:${transferId}`;
const REFUND_JOURNAL_KIND = 'refund';
export const closedCaseKey = (transferId: string): string => `load-member-closed:${transferId}`;
export const closedRefundCaseKey = (loadTransferId: string): string => `load-member-closed-refund:${loadTransferId}`;

/** Thrown by the credit journals' guard when the member has closed. Not a `DomainError`: the error-code set is closed and `MEMBER_CLOSED` is a failure code. */
export class MemberClosedError extends Error {
  constructor() {
    super(MEMBER_CLOSED);
    this.name = 'MemberClosedError';
  }
}

/** The plain, lock-free read before a vendor credit: true when the load's member has closed. An institution deposit is never checked. */
export async function isClosedLoad(db: Pick<SqlClient, 'query'>, transfer: Transfer): Promise<boolean> {
  if (transfer.kind !== 'load' || transfer.toPartyId === undefined) return false;
  return anyClosed(db, [transfer.toPartyId]);
}

/**
 * The `ledger.post` guard of the `load`, `load_hold` and `load_release` journals (T-1232): inside the posting transaction, after the replay check and
 * before anything is written, the member's user row is read `for share`. A closed member throws `MemberClosedError`. Undefined for a deposit.
 * Lock order: this user row first, then the balance rows in account-id order, the closure's order (see `ClosureService.settle`).
 */
export function closedGuard(transfer: Transfer): ((tx: SqlClient) => Promise<void>) | undefined {
  const member = transfer.toPartyId;
  if (transfer.kind !== 'load' || member === undefined) return undefined;
  return async (tx) => {
    if (!(await noneClosed(tx, [member]))) throw new MemberClosedError();
  };
}

/** Thrown inside a lock-holding transaction when the other side (the refund, or the return's reversal of `:closed`) got there first. */
export class ClosedRaceLost extends Error {
  readonly reason: 'refund_started' | 'load_moved' | 'reversed' | 'stale' | 'refund_cancelled' | 'after_credit';
  constructor(reason: ClosedRaceLost['reason']) {
    super(`closed-load race lost: ${reason}`);
    this.name = 'ClosedRaceLost';
    this.reason = reason;
  }
}

/**
 * The turn-taking of a closed-load refund and a vendor return (T-1351): both lock the load's `ops.transfer` row `for update`, then look.
 * `refundGuard` (before the refund transfer is created): the load must still be `submitted` and `:closed` not reversed. `returnGuard` (before
 * `:closed` is reversed): no refund transfer exists. Whoever locks second sees the first's work, so the money goes back once.
 */
const lockLoad = (tx: SqlClient, loadId: string) => tx.query<{ state: string }>('select state from ops.transfer where id = $1 for update', [loadId]);
const LIVE = new Set(['submitted', 'pending_hold', 'pending']);
/** A posted journal reverses the one keyed `$n`, whatever its own key (a vendor return's `{key}:reversal` or a staff correction). */
const reversedSql = (n: number): string => `exists(select 1 from ledger.journal r join ledger.journal j on j.id = r.reverses_id where j.idempotency_key = $${n})`;
/** The refusal left this load with the credit: its case says so, whatever people did with the case since. */
const leftWithCredit = async (db: Pick<SqlClient, 'query'>, load: Transfer): Promise<boolean> =>
  Boolean((await db.query(`select 1 from ops.case where dedupe_key = $1 and payload->>'stage' = 'after_credit'`, [closedCaseKey(load.id)])).rows[0]);
/**
 * The guard of the `:closed` journal and, with `forRefund`, of the refund transfer: the load row is locked and must still be live. A refund also needs
 * the booking not reversed and the load not left with the credit.
 */
export const liveGuard = (load: Transfer, forRefund: boolean) => async (tx: SqlClient): Promise<void> => {
  const row = (await lockLoad(tx, load.id)).rows[0];
  if (!row || !LIVE.has(row.state)) throw new ClosedRaceLost('load_moved');
  if (!forRefund) return;
  if ((await tx.query<{ reversed: boolean }>(`select ${reversedSql(1)} as reversed`, [closedKey(load.idempotencyKey)])).rows[0]!.reversed) throw new ClosedRaceLost('reversed');
  if (await leftWithCredit(tx, load)) throw new ClosedRaceLost('after_credit');
};
export const refundGuard = (load: Transfer) => liveGuard(load, true);
/** A refund counts as "a refund exists" unless it was cancelled before it was sent (T-1396); a `failed` one still counts (T-1351). */
const COUNTED_REFUND = `idempotency_key = $1 and state <> 'cancelled'`;
export const returnGuard = (load: Transfer) => async (tx: SqlClient): Promise<void> => {
  await lockLoad(tx, load.id);
  if ((await tx.query(`select 1 from ops.transfer where ${COUNTED_REFUND}`, [closedRefundKey(load.id)])).rows[0]) throw new ClosedRaceLost('refund_started');
};

/**
 * The guard of the refund's `submit` (called with the refund row already locked by `apply`): a refund the return cancelled is not sent, and the load
 * row is then locked and must still be live with no `:closed:reversal`. Once this commits the refund is `submitted` and the return's cancel loses.
 */
export const sendGate = (load: Transfer) => async (tx: SqlClient, current: Transfer): Promise<void> => {
  if (current.state === 'cancelled') throw new ClosedRaceLost('refund_cancelled');
  await liveGuard(load, true)(tx);
};

/** The same check for a refund already `submitted` with no vendor ref, in its own transaction before the vendor call: refund row first, then the load row. */
const noRefGate = (d: Pick<ClosedDeps, 'db'>, load: Transfer, refundId: string): Promise<void> =>
  d.db.transaction(async (tx) => {
    const row = (await tx.query<{ state: string }>('select state from ops.transfer where id = $1 for update', [refundId])).rows[0];
    if (row?.state === 'cancelled') throw new ClosedRaceLost('refund_cancelled');
    await liveGuard(load, true)(tx);
  });

/**
 * Cancels a refund that was never sent (a return found it `created`), under the load row's lock: the refund row is locked by `apply`, then the load
 * row here. A refund no longer `created` (A's `sendGate` won) throws `refund_started`, and the caller applies T-1351's rule. No journal is posted.
 */
async function cancelUnsent(transfers: TransferService, load: Pick<Transfer, 'id'>, refund: Transfer, now: Date, reason = 'load returned before the refund was sent'): Promise<void> {
  await transfers.apply(refund.id, 'cancel', now, {
    reason,
    guard: async (tx, current) => {
      await lockLoad(tx, load.id);
      if (current.state !== 'created') throw new ClosedRaceLost(current.state === 'cancelled' ? 'refund_cancelled' : 'refund_started');
    },
  });
}

/**
 * The refund a vendor return has to reckon with (T-1396): none when there is no refund transfer or it was cancelled; one found `created` is cancelled
 * first (so it is never sent) and counts as none. A refund the send gate got to first (`refund_started`) is returned as it stands.
 */
export async function countedRefund(transfers: TransferService, load: Transfer, now: Date): Promise<Transfer | undefined> {
  let refund = await transfers.byKey(closedRefundKey(load.id));
  if (refund?.state === 'created') {
    try {
      await cancelUnsent(transfers, load, refund, now);
    } catch (e) {
      if (!(e instanceof ClosedRaceLost)) throw e;
    }
    refund = await transfers.byKey(closedRefundKey(load.id));
  }
  return refund?.state === 'cancelled' ? undefined : refund;
}

/**
 * The guard of `apply('fail')` for a vendor return (run under the load row's lock): what `fail()` decided from its reads must still hold. A refund
 * transfer it did not see, or a `:closed` booking posted after its reads and never reversed, throws `stale` and `fail()` decides again.
 */
export const failGuard = (load: Transfer, knownRefund: boolean) => async (tx: SqlClient): Promise<void> => {
  const k = closedKey(load.idempotencyKey);
  const r = (await tx.query<{ refund: boolean; closed: boolean; reversed: boolean }>(
    `select exists(select 1 from ops.transfer where idempotency_key = $1 and state <> 'cancelled') as refund, exists(select 1 from ledger.journal where idempotency_key = $2) as closed,
            ${reversedSql(2)} as reversed`, [closedRefundKey(load.id), k])).rows[0]!;
  if (r.refund !== knownRefund || (!r.refund && r.closed && !r.reversed)) throw new ClosedRaceLost('stale');
};

export interface ClosedDeps {
  db: Database;
  port: FundingPort;
  ledger: PostgresLedger;
  accounts: AccountService;
  transfers: TransferService;
  /** Registry provider name, the key space of ops.external_ref. */
  provider: string;
}

/** The parts of `LoadService` this step calls back into. */
export interface ClosedSteps {
  /** The existing read of our own records: the vendor load id when the vendor may already have credited the wallet. Read after the suspense booking (T-1999). */
  creditMayHaveMoved(transfer: Transfer): Promise<string | undefined>;
  fail(transfer: Transfer, code: string, now: Date): Promise<Transfer>;
  recordAsked(transferId: string, now: Date): Promise<void>;
  vendorLoadOf(transferId: string): Promise<string | undefined>;
}

/** What the vendor says of the load: its id when the caller has it, and its status (`on_hold` means it has collected but cannot be refunded yet). */
export interface ClosedVendor {
  loadId?: string;
  status: string;
}

/**
 * A load that must not credit a closed member. The suspense journal comes FIRST, then one of three branches (T-1999: from the booking on no credit
 * can begin, so what is read after it decides):
 *  1. The vendor may already have credited (our records only): no refund (refunding as well could pay out twice). Case `after_credit`, then the load fails MEMBER_CLOSED. Terminal; `fail` opens its own `before_journal` case. The money stays in `suspense`.
 *  2. The vendor holds the money (ACH `on_hold`): case `awaiting_vendor`, the vendor asked again in 6 hours. NOT terminal.
 *  3. Otherwise: the tracked refund, then the case, and the load fails LAST, so a crash before it leaves the load
 *     `submitted` and the sweep reruns the step with the same keys.
 */
export async function refuseClosed(d: ClosedDeps, steps: ClosedSteps, transfer: Transfer, vendor: ClosedVendor, now: Date): Promise<Transfer> {
  try {
    return await refuse(d, steps, transfer, vendor, now);
  } catch (e) {
    if (e instanceof ClosedRaceLost) return raceLost(d, transfer, e, vendor, now);
    throw e;
  }
}

/**
 * A vendor return got to the load first (a reversal of `:closed` is under way or done, or the load is already failed): it owns the money and
 * nothing is booked or refunded. A load the sweep failed as unpaid (`ENDED_UNPAID`) and the vendor now shows paid opens its late-payment case instead (T-1460, T-2024). A load that is neither live nor failed (settled, cancelled) has a booking nobody will undo: a case, never silence.
 */
async function raceLost(d: ClosedDeps, transfer: Transfer, e: ClosedRaceLost, vendor: ClosedVendor, now: Date): Promise<Transfer> {
  const current = (await d.transfers.get(transfer.id)) ?? transfer;
  // A load that ended unpaid was paid after all (T-1460, T-2024): a case for people and nothing else. Not a vendor return, and no `:closed` journal exists to
  // reverse (the expiry refuses a load that has one, and `liveGuard` refused the new one).
  if (current.state === 'failed' && ENDED_UNPAID.has(current.failureCode)) {
    await openLateCase(d.db, current, vendor.loadId ?? (await refOf(d.db, 'transfer', transfer.id, d.provider)), vendor.status, [], now);
    return current;
  }
  // A vendor return failed the load after it decided there was nothing to reverse, and this run's `:closed` booking came after: reverse it, once.
  // A refund this run made and never sent (still `created`) is cancelled first, so it counts as none (T-1396); a cancelled one never counts.
  const returned = current.state === 'failed' && current.failureCode !== MEMBER_CLOSED;
  const refund = returned ? await countedRefund(d.transfers, transfer, now) : undefined;
  if (returned && !refund) {
    const posted = (await d.db.query<{ id: string }>(`select id from ledger.journal where idempotency_key = $1 and not ${reversedSql(1)}`, [closedKey(transfer.idempotencyKey)])).rows[0];
    if (posted) {
      try {
        await d.ledger.reverse(posted.id, `${closedKey(transfer.idempotencyKey)}:reversal`, { guard: returnGuard(transfer) });
      } catch (err) {
        if (!(err instanceof ClosedRaceLost)) throw err;
      }
    }
  }
  if (e.reason === 'load_moved' && current.state !== 'failed') {
    await reopenableCase(d.db, {
      kind: CLOSED_REFUND_FAILED_CASE, dedupeKey: closedRefundCaseKey(transfer.id), severity: 'high', now,
      payload: { loadTransferId: transfer.id, reason: 'load_moved', loadState: current.state },
    });
  }
  return current;
}

async function refuse(d: ClosedDeps, steps: ClosedSteps, transfer: Transfer, vendor: ClosedVendor, now: Date): Promise<Transfer> {
  const partyId = transfer.toPartyId!;
  const loadId = vendor.loadId ?? (await steps.vendorLoadOf(transfer.id));
  if (!loadId && vendor.status !== 'on_hold') throw new Error(`Load ${transfer.id} has no vendor id to refund`);
  await postSuspense(d, transfer, loadId, now);
  if (await endsWithCredit(d, steps, transfer, partyId, now)) return closingFail(d, steps, transfer, now);
  if (vendor.status === 'on_hold') {
    await openClosedCase(d, transfer, partyId, 'awaiting_vendor', undefined, now);
    // Our own record of the ask: `stale()` returns the load again only HELD_RECHECK_MS later; a webhook still reaches it at once.
    await steps.recordAsked(transfer.id, now);
    return transfer;
  }
  const refund = await refundClosed(d, transfer, loadId!, now);
  if (refund.state === 'failed') await escalate(d, transfer, refund, now);
  await openClosedCase(d, transfer, partyId, 'refund', refund.id, now);
  return closingFail(d, steps, transfer, now);
}

/**
 * Whether the load is left with the credit (branch 1), decided once and after the suspense booking (T-1999). The `after_credit` case is the record of
 * it, written under the load row's lock, so a rerun ends there whatever the vendor answered since. A refund another run started after this run's look
 * at the refunds was decided on a later read of the attempts: this run steps back.
 */
async function endsWithCredit(d: ClosedDeps, steps: ClosedSteps, load: Transfer, partyId: string, now: Date): Promise<boolean> {
  const known = await d.transfers.byKey(closedRefundKey(load.id));
  const moved = await steps.creditMayHaveMoved(load);
  if (await leftWithCredit(d.db, load)) return true;
  // No lock is needed for a no: no attempt can begin any more, and the refund's guards look for the case again under the lock.
  if (!moved) return false;
  return d.db.transaction(async (tx) => {
    await lockLoad(tx, load.id);
    if (!known && (await tx.query('select 1 from ops.transfer where idempotency_key = $1', [closedRefundKey(load.id)])).rows[0]) throw new ClosedRaceLost('stale');
    await openClosedCase({ db: tx }, load, partyId, 'after_credit', undefined, now);
    // A case already there for another stage (`awaiting_vendor`) becomes the record: only its stage changes, never its status or its assignee.
    await tx.query(`update ops.case set payload = payload || '{"stage":"after_credit"}'::jsonb where dedupe_key = $1 and payload->>'stage' is distinct from 'after_credit'`, [closedCaseKey(load.id)]);
    return true;
  });
}

/**
 * The closing `fail(MEMBER_CLOSED)` of branch 1 and branch 3 (T-1402). A vendor return can fail the load between this run's last step and its `fail`; the
 * state machine then answers `IDEMPOTENCY_CONFLICT`. When the load is `failed` with a vendor code, the return owns it: that is a lost race, handled by
 * `raceLost` (nothing booked, cancelled or sent here; the return's `fail()` opened the returned case). Anything else is rethrown unchanged: another
 * error, a load still live, or one already failed `MEMBER_CLOSED` (two refusal runs). Caught by code and checked against the row, never by message.
 */
async function closingFail(d: ClosedDeps, steps: ClosedSteps, transfer: Transfer, now: Date): Promise<Transfer> {
  try {
    return await steps.fail(transfer, MEMBER_CLOSED, now);
  } catch (e) {
    if (e instanceof DomainError && e.code === 'IDEMPOTENCY_CONFLICT') {
      const current = await d.transfers.get(transfer.id);
      if (current?.state === 'failed' && current.failureCode !== MEMBER_CLOSED) throw new ClosedRaceLost('load_moved');
    }
    throw e;
  }
}

/** The suspense journal: partner_settlement +amount (the side the load's own settle journal debits), suspense -amount; no member account is touched. */
async function postSuspense(d: ClosedDeps, transfer: Transfer, loadId: string | undefined, now: Date): Promise<void> {
  const { minor, currency } = transfer.amount;
  const workflowId = transfer.idempotencyKey;
  await d.ledger.post({
    idempotencyKey: closedKey(workflowId),
    kind: CLOSED_JOURNAL_KIND,
    transferId: transfer.id,
    effectiveAt: now,
    postings: [
      { accountId: await d.accounts.systemAccount('partner_settlement', currency), currency, amountMinor: minor },
      { accountId: await d.accounts.systemAccount('suspense', currency), currency, amountMinor: -minor },
    ],
    metadata: { workflowId, provider: d.provider, ...(loadId ? { loadId } : {}), reason: MEMBER_CLOSED },
  }, liveGuard(transfer, false));
}

/**
 * The tracked refund, the closure's model (`ClosureService.takeUp`, which sets the amount aside from a wallet this load never credited, so it is
 * not reused). The refund transfer is found by its key and the vendor is not asked to refund twice once it has a ref; a rerun after a crash reads
 * the refund it already made. `succeeded` books the money back out of `suspense`, `failed` fails the transfer, `pending` leaves it `submitted`
 * for T-1352's poll. An outage throws and leaves the transfer `submitted` with no ref: the rerun calls again with the same key.
 */
async function refundClosed(d: ClosedDeps, load: Transfer, loadId: string, now: Date): Promise<Transfer> {
  const key = closedRefundKey(load.id);
  let t = (await d.transfers.byKey(key)) ?? (await d.transfers.create({ idempotencyKey: key, kind: 'refund', fromPartyId: load.toPartyId!, amount: load.amount }, now, refundGuard(load)));
  if (t.state === 'cancelled') throw new ClosedRaceLost('refund_cancelled');
  // Sent only after a `submit` taken under the load row's lock while the load is live (`sendGate`), or, for a refund already submitted with no ref, the same check.
  let gated = false;
  if (t.state === 'created') {
    t = await d.transfers.apply(t.id, 'submit', now, { reason: 'closed member load refund', guard: sendGate(load) });
    gated = true;
  }
  if (t.state !== 'submitted') return t;
  const known = await refOf(d.db, 'refund', t.id, d.provider);
  if (!known && !gated) await noRefGate(d, load, t.id);
  let refund: Refund;
  if (known) {
    try {
      refund = await d.port.getRefund(known);
    } catch (e) {
      if (e instanceof FundingError && e.code === 'PROVIDER_UNAVAILABLE') throw unavailable();
      // Any other vendor answer would be retried by the sweep forever with nobody told: a case makes it visible, the refund stays `submitted`.
      if (e instanceof FundingError) {
        await reopenableCase(d.db, {
          kind: CLOSED_REFUND_FAILED_CASE, dedupeKey: closedRefundCaseKey(load.id), severity: 'high', now,
          payload: { loadTransferId: load.id, refundTransferId: t.id, failureCode: e.code },
        });
        return t;
      }
      throw e;
    }
  } else {
    try {
      refund = await d.port.refund({ loadId, amount: load.amount }, key);
    } catch (e) {
      if (e instanceof FundingError && e.code === 'PROVIDER_UNAVAILABLE') throw unavailable();
      if (e instanceof FundingError) return d.transfers.apply(t.id, 'fail', now, { failureCode: e.code, reason: e.message.slice(0, 200) });
      throw e;
    }
    await linkRef(d.db, { entityType: 'refund', entityId: t.id, provider: d.provider, externalId: refund.refundId });
  }
  return applyClosedRefund(d, t, refund, now);
}

const unavailable = (): DomainError => new DomainError('PROVIDER_UNAVAILABLE', 'Funding is temporarily unavailable; try again');

/**
 * The check before a refund of an ended load is asked for again, in a transaction of its own: the refund's row, then the load's, as `noRefGate`. The
 * refund MUST be `submitted`, the load `failed` and not left with the credit: a member who may have the money is a person's to decide.
 */
const endedGate = (d: Pick<ClosedDeps, 'db'>, load: Transfer, refundId: string): Promise<void> =>
  d.db.transaction(async (tx) => {
    await refundOpenGuard(refundId)(tx);
    if ((await lockLoad(tx, load.id)).rows[0]?.state !== 'failed') throw new ClosedRaceLost('load_moved');
    if (await leftWithCredit(tx, load)) throw new ClosedRaceLost('after_credit');
  });

/**
 * The worker's turn of a closed-load refund with no reference at the bound provider (T-2014). While the load has not ended its own rerun goes on with
 * the refund, and nothing is done here; nor is anything written when another provider holds the load. A refund the vendor made under this key is the
 * answer, whatever the load reads now; a load it reads returned, with no refund under the key, is refused. An outage throws and changes nothing.
 */
export async function followClosedRefund(d: ClosedDeps, refund: Transfer, now: Date): Promise<void> {
  const loadTransferId = loadIdOf(refund);
  const loadId = await refOf(d.db, 'transfer', loadTransferId, d.provider);
  const load = loadId ? await d.transfers.get(loadTransferId) : undefined;
  if (!loadId || load?.state !== 'failed') return;
  try {
    if (refund.state === 'created') return await cancelUnsent(d.transfers, load, refund, now, 'load ended before the refund was sent');
    await endedGate(d, load, refund.id);
  } catch (e) {
    if (e instanceof ClosedRaceLost) return;
    throw e;
  }
  let answer: Refund;
  try {
    answer = await d.port.refund({ loadId, amount: refund.amount }, refund.idempotencyKey);
  } catch (e) {
    if (!(e instanceof FundingError)) throw e;
    if (e.code === 'PROVIDER_UNAVAILABLE') throw unavailable();
    await endRefused(d, refund, e.code, e.message.slice(0, 200), now);
    return;
  }
  await linkRef(d.db, { entityType: 'refund', entityId: refund.id, provider: d.provider, externalId: answer.refundId });
  await applyClosedRefund(d, refund, answer, now);
}

export interface ClosedRefundDeps {
  db: Database;
  ledger: PostgresLedger;
  accounts: AccountService;
  transfers: TransferService;
  provider: string;
}

/**
 * The state step of a closed-load refund, run on the first answer (`refundClosed`) and on every poll answer (T-1352), the one place that settles
 * or fails it. `succeeded` posts the release journal (`settleKey(closedRefundKey(loadId))`, found by its key on a replay) and settles the refund
 * transfer with it; `failed` fails it with the vendor's code and opens the refund-failed case; `pending` changes nothing. The refund transfer's row
 * is locked `for update` (`refundOpenGuard`) in both the journal's transaction and the transition, so a poll and a rerun that run at the same time
 * cannot both settle, or one settle and the other fail: whoever locks second finds it no longer `submitted` and returns what is there.
 */
export async function applyClosedRefund(d: ClosedRefundDeps, refundTransfer: Transfer, refund: Refund, now: Date): Promise<Transfer> {
  if (refund.status === 'pending') return refundTransfer;
  if (refund.status === 'failed') return endRefused(d, refundTransfer, refund.failureCode ?? 'REFUND_FAILED', 'vendor refused the refund', now);
  const guard = refundOpenGuard(refundTransfer.id);
  try {
    const { minor, currency } = refundTransfer.amount;
    const journal = await d.ledger.post({
      idempotencyKey: settleKey(refundTransfer.idempotencyKey),
      kind: REFUND_JOURNAL_KIND,
      transferId: refundTransfer.id,
      effectiveAt: now,
      postings: await releasePostings(d, minor, currency),
      metadata: { closedLoad: true, provider: d.provider, refundId: refund.refundId, loadId: refund.loadId },
    }, guard);
    return await d.transfers.apply(refundTransfer.id, 'settle', now, { journalId: journal.id, guard });
  } catch (e) {
    if (e instanceof ClosedRaceLost) return (await d.transfers.get(refundTransfer.id)) ?? refundTransfer;
    throw e;
  }
}

/**
 * Ends a refund the vendor refused `failed` with its code. The refund-failed case is written in the transition's own transaction (after the lock,
 * before the state change): both commit or neither does, so a crash can never leave a failed refund nobody was told about, and the run that asks
 * again redoes both. A refund that another run ended first is returned as it stands.
 */
async function endRefused(d: Pick<ClosedRefundDeps, 'transfers'>, refund: Transfer, code: string, reason: string, now: Date): Promise<Transfer> {
  try {
    return await d.transfers.apply(refund.id, 'fail', now, {
      failureCode: code, reason,
      guard: async (tx, current) => {
        await refundOpenGuard(refund.id)(tx);
        await escalateOn(tx, loadIdOf(current), current.id, code, now);
      },
    });
  } catch (e) {
    if (e instanceof ClosedRaceLost) return (await d.transfers.get(refund.id)) ?? refund;
    throw e;
  }
}

/** Locks the refund transfer's row and requires it still `submitted`: a refund already settled or failed by the other side is not touched again. */
const refundOpenGuard = (refundId: string) => async (tx: SqlClient): Promise<void> => {
  const row = (await tx.query<{ state: string }>('select state from ops.transfer where id = $1 for update', [refundId])).rows[0];
  if (row?.state !== 'submitted') throw new ClosedRaceLost('stale');
};

const loadIdOf = (refund: Transfer): string => refund.idempotencyKey.slice(CLOSED_REFUND_PREFIX.length);

/** A refund the vendor has not confirmed or refused this long after the refund transfer was made is put in front of a person. */
export const REFUND_UNCONFIRMED_AFTER_MS = 24 * 3_600_000;
export const REFUND_UNCONFIRMED = 'REFUND_UNCONFIRMED';

/**
 * The closed-load refunds to follow (T-1352): this market's `closed-load:` refund transfers left `submitted` for `olderThanMs` or more, with a
 * vendor refund ref of this funding provider. Least-recently-read first (T-1395): a refund never read comes first, then the one read longest ago
 * (`ops.load_check.last_asked_at`, written by `markRefundRead` before each read), so with N pending refunds each is read at least once every
 * ceil(N / limit) cycles and a run of stuck ones cannot starve the rest. Ties: those without a `REFUND_UNCONFIRMED` case first, then oldest first
 * by `created_at`. A closure's own refund (`closure:{partyId}:`) never matches, and a refund with no ref (the outage case) is
 * the load's rerun to make, or `followClosedRefund`'s once the load has ended (T-2014).
 * `LoadService.stale()` is unaffected by these marker rows: its `load_check` clauses join on its own `load` and `deposit` rows, never a refund transfer.
 */
export async function pendingClosedRefunds(db: Pick<SqlClient, 'query'>, transfers: TransferService, now: Date, olderThanMs: number, limit: number, provider: string): Promise<Transfer[]> {
  // Refunds a person was already told about (a `REFUND_UNCONFIRMED` case, open or decided) go last among equals, so a run of stuck refunds cannot fill the limit and starve newer ones.
  const rows = (await db.query<{ id: string }>(
    `select t.id from ops.transfer t
       left join ops.case c on c.dedupe_key = $5 || substr(t.idempotency_key, $6)
       left join ops.load_check lc on lc.transfer_id = t.id
      where t.kind = 'refund' and t.idempotency_key like $1 and t.state = 'submitted' and t.market = $2 and t.updated_at <= $3
        and exists (select 1 from ops.external_ref r where r.entity_type = 'refund' and r.entity_id = t.id and r.provider = $7)
      order by lc.last_asked_at asc nulls first, coalesce(c.payload->>'failureCode', '') = $8, t.created_at, t.id limit $4`,
    [`${CLOSED_REFUND_PREFIX}%`, transfers.market, new Date(now.getTime() - olderThanMs), limit, closedRefundCaseKey(''), CLOSED_REFUND_PREFIX.length + 1, provider, REFUND_UNCONFIRMED])).rows;
  return transfers.getMany(rows.map((r) => r.id));
}

/**
 * Notes that the vendor is about to be asked about a closed-load refund (T-1395): the `ops.load_check` upsert `LoadService.recordAsked` uses, never
 * moving the time backwards. Called right BEFORE each `getRefund`, so a read that throws still moves that refund to the back of the queue.
 */
export async function markRefundRead(db: Pick<SqlClient, 'query'>, refundTransferId: string, now: Date): Promise<void> {
  await db.query(`insert into ops.load_check (transfer_id, last_asked_at) values ($1, $2) on conflict (transfer_id) do update set last_asked_at = excluded.last_asked_at where ops.load_check.last_asked_at < excluded.last_asked_at`, [refundTransferId, now]);
}

/**
 * A refund still `submitted` 24 hours after its transfer was made (the vendor keeps answering `pending`, or its read keeps failing), or still `created`
 * (T-2014): the refund-failed case is opened with `REFUND_UNCONFIRMED` and the refund's state so a person looks. The transfer stays as it is and
 * polling goes on. `openCase` leaves an existing case alone and never reopens a resolved one, so a person's decision is not undone every cycle. True
 * when a case was opened.
 *
 * Decided under the refund transfer's row lock (T-1395): `refund` is used only for its id. The row is read `for update` (the row `refundOpenGuard` and
 * the `fail` / `settle` transitions lock), and the case is opened only if it is still under way and 24 hours old. A refusal or settlement that
 * commits first is therefore never overwritten by, or answered with, an unconfirmed case; one that commits after finds the case and brings it to the
 * vendor's code (`escalateOn`). The load row is not locked: one row per transaction, so the lock order with T-1351's guards is unchanged.
 */
export async function openUnconfirmedRefundCase(d: Pick<ClosedRefundDeps, 'db'>, refund: Transfer, now: Date): Promise<boolean> {
  return d.db.transaction(async (tx) => {
    const row = (await tx.query<{ state: string; created_at: Date | string }>('select state, created_at from ops.transfer where id = $1 for update', [refund.id])).rows[0];
    if ((row?.state !== 'created' && row?.state !== 'submitted') || now.getTime() - new Date(row.created_at).getTime() < REFUND_UNCONFIRMED_AFTER_MS) return false;
    const loadId = loadIdOf(refund);
    return openCase(tx, {
      kind: CLOSED_REFUND_FAILED_CASE, dedupeKey: closedRefundCaseKey(loadId), severity: 'high', now,
      payload: { loadTransferId: loadId, refundTransferId: refund.id, failureCode: REFUND_UNCONFIRMED, refundState: row.state },
    });
  });
}

/**
 * The one opener of `load_member_closed_returned` (T-1408, REQ-WAL-005, REQ-WAL-002). Both paths call it: a return that found the load live
 * (`before_refusal`, T-1396) and a vendor read of a load already refused `MEMBER_CLOSED` (`after_refusal`, T-1399). Severity comes from our refund
 * at the call: `critical` when it is `submitted` or `settled` (the payer may hold the money twice), else `high`; `REFUNDED` is Crowded reporting OUR
 * refund, so at `after_refusal` with a counted refund it returns before any statement (the T-1352 poll settles the refund), and at `before_refusal`
 * it stays `high` (T-1351). The case reopens like every other load case (`reopenableCase`), and a `critical` call raises an open or investigating
 * `high` row to `critical`, keeping its status, assignee and any `reopened`; severity is never lowered. Ids and codes only; nothing is posted.
 */
async function openReturned(db: Pick<ClosedDeps, 'db'>['db'], load: Transfer, refund: Transfer | undefined, failureCode: string, stage: 'before_refusal' | 'after_refusal', now: Date): Promise<void> {
  const underWay = refund?.state === 'submitted' || refund?.state === 'settled';
  if (stage === 'after_refusal' && failureCode === 'REFUNDED' && underWay) return;
  const critical = underWay && failureCode !== 'REFUNDED';
  const dedupeKey = closedReturnedCaseKey(load.id);
  const payload = {
    transferId: load.id, partyId: load.toPartyId,
    ...(refund ? { refundTransferId: refund.id } : {}),
    refundState: refund?.state ?? 'none', failureCode, stage,
  };
  await reopenableCase(db, { kind: CLOSED_RETURNED_CASE, dedupeKey, severity: critical ? 'critical' : 'high', payload, now });
  if (!critical) return;
  await db.query(
    `update ops.case set severity = 'critical',
       payload = $2::jsonb || case when payload ? 'reopened' then jsonb_build_object('reopened', payload->'reopened') else '{}'::jsonb end
         || jsonb_build_object('raised', jsonb_build_object('at', $3::timestamptz, 'was', severity, 'refundState', payload->>'refundState', 'stage', payload->>'stage'))
     where dedupe_key = $1 and status in ('open', 'investigating') and severity <> 'critical'`,
    [dedupeKey, JSON.stringify(payload), now],
  );
}

/**
 * A vendor return (`fail` with a vendor code) on a load whose closed-load refund transfer exists, the load still live (`before_refusal`): `:closed` is
 * left in place (the release journal or finance owns that money). A failed refund opens the refund-failed case; otherwise `load_member_closed_returned`.
 */
export async function openClosedReturnedCase(db: Pick<ClosedDeps, 'db'>['db'], load: Transfer, refund: Transfer, failureCode: string, now: Date): Promise<void> {
  if (refund.state === 'failed') return escalate({ db }, load, refund, now);
  await openReturned(db, load, refund, failureCode, 'before_refusal', now);
}

/** A vendor `failed` read on a load already refused `MEMBER_CLOSED` (`after_refusal`, T-1399): the same case through the same core. */
export async function openClosedLateReturnCase(db: Pick<ClosedDeps, 'db'>['db'], load: Transfer, refund: Transfer | undefined, failureCode: string, now: Date): Promise<void> {
  await openReturned(db, load, refund, failureCode, 'after_refusal', now);
}

/** The release journal's postings: suspense +amount, partner_settlement -amount (the side the closure's refund journal credits). */
async function releasePostings(d: Pick<ClosedDeps, 'accounts'>, minor: bigint, currency: Transfer['amount']['currency']): Promise<Posting[]> {
  return [
    { accountId: await d.accounts.systemAccount('suspense', currency), currency, amountMinor: minor },
    { accountId: await d.accounts.systemAccount('partner_settlement', currency), currency, amountMinor: -minor },
  ];
}

/** A refund the vendor will not make: the money is at the vendor and no refund is on its way. A second case, never relying on the first to change. T-1352 opens the same one. */
export async function escalate(d: Pick<ClosedDeps, 'db'>, load: Transfer, refund: Transfer, now: Date): Promise<void> {
  await escalateOn(d.db, load.id, refund.id, refund.failureCode ?? 'REFUND_FAILED', now);
}

/**
 * The refund-failed case on `db` (a transaction when the caller has one). One case per load: a resolved or dismissed one is reopened; an open one is
 * left alone EXCEPT one T-1352 opened as `REFUND_UNCONFIRMED`, whose payload is brought to the vendor's refusal (the old code is kept as `was`), since
 * the refund is no longer unconfirmed.
 */
async function escalateOn(db: SqlClient, loadId: string, refundId: string, failureCode: string, now: Date): Promise<void> {
  const dedupeKey = closedRefundCaseKey(loadId);
  const payload = { loadTransferId: loadId, refundTransferId: refundId, failureCode };
  if (failureCode !== REFUND_UNCONFIRMED) {
    await db.query(
      `update ops.case set payload = $2::jsonb || jsonb_build_object('was', payload->>'failureCode')
        where dedupe_key = $1 and status in ('open', 'investigating') and payload->>'failureCode' = $3`, [dedupeKey, JSON.stringify(payload), REFUND_UNCONFIRMED]);
  }
  await reopenableCase(db, { kind: CLOSED_REFUND_FAILED_CASE, dedupeKey, severity: 'high', now, payload });
}

/** The one case per load for people (`openCase` leaves an existing one alone); payload ids only, the amount is in the suspense journal. */
async function openClosedCase(d: { db: SqlClient }, load: Transfer, partyId: string, stage: 'after_credit' | 'awaiting_vendor' | 'refund', refundTransferId: string | undefined, now: Date): Promise<void> {
  await openCase(d.db, {
    kind: CLOSED_CASE, dedupeKey: closedCaseKey(load.id), severity: 'high', now,
    payload: { transferId: load.id, partyId, stage, ...(refundTransferId ? { refundTransferId } : {}) },
  });
}
