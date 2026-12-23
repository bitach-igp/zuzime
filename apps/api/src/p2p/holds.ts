// New-pair holds (T-0506, REQ-PAY-003): the first send over ₪500 (or its dollar cousin) to a counterparty
// the member has never paid waits two hours, during which the sender may cancel. The hold reserves the
// money: wallet → pending on the sender's side under `{key}:hold`, so it cannot be spent twice while it
// waits. A cancel reverses that journal; the release, by the worker when the two hours pass, posts
// pending(sender) → wallet(recipient) under `{key}:release` and the send settles as any other. Only one of
// the two journals is ever posted (T-1994): each is posted under the lock of the transfer's row (`endsOnce`). A hold is returned by
// whatever reversed its journal (T-1969), a ledger correction included.
import { DomainError, type Currency, type Money } from '@zuz/domain';
import type { Database, SqlClient } from '../db.ts';
import type { AccountService } from '../ledger/accounts.ts';
import type { PostgresLedger } from '../ledger/post.ts';
import type { Transfer, TransferService } from '../transfers/service.ts';
import { RequestClosedError } from './requests.ts';
import { isLedgerSend } from './send.ts';
import { holdKey, releaseKey, settleKey } from '../transfers/journal-keys.ts';

export const HOLD_MS = 2 * 60 * 60_000;
/** Above this, a first send to a new counterparty holds (REQ-PAY-003: ₪500). */
export const HOLD_THRESHOLD_MINOR: Readonly<Record<Currency, bigint>> = { ILS: 50_000n, USD: 15_000n };
export const HOLD_JOURNAL_KIND = 'p2p_hold';
export const RELEASE_JOURNAL_KIND = 'p2p_release';
export { holdKey, releaseKey };
/** The journal that returns a hold to the sender. */
const returnKey = (workflowId: string): string => `${holdKey(workflowId)}:reversal`;

export class P2pHoldService {
  private readonly db: Database;
  private readonly ledger: PostgresLedger;
  private readonly accounts: AccountService;
  private readonly transfers: TransferService;
  constructor(
    db: Database,
    ledger: PostgresLedger,
    accounts: AccountService,
    transfers: TransferService,
  ) {
    this.db = db;
    this.ledger = ledger;
    this.accounts = accounts;
    this.transfers = transfers;
  }

  /** A new pair is one with no settled send from this member to that one, in any currency. */
  async isNewPair(fromPartyId: string, toPartyId: string): Promise<boolean> {
    const r = await this.db.query<{ n: number }>(`select count(*)::int as n from ops.transfer where kind = 'p2p' and from_party_id = $1 and to_party_id = $2 and state = 'settled'`, [fromPartyId, toPartyId]);
    return r.rows[0]!.n === 0;
  }

  async shouldHold(fromPartyId: string, toPartyId: string, amount: Money): Promise<boolean> {
    if (amount.minor <= HOLD_THRESHOLD_MINOR[amount.currency]) return false;
    return this.isNewPair(fromPartyId, toPartyId);
  }

  /** Reserves the money and parks the transfer for two hours. */
  async hold(transfer: Transfer, workflowId: string, now: Date, extraGuard?: (tx: SqlClient) => Promise<void>): Promise<Transfer> {
    const { currency } = transfer.amount;
    const wallet = await this.accounts.memberAccount(transfer.fromPartyId!, 'wallet', currency);
    const pending = await this.accounts.memberAccount(transfer.fromPartyId!, 'pending', currency);
    let journal;
    try {
      journal = await this.ledger.postNoOverdraft({
        idempotencyKey: holdKey(workflowId),
        kind: HOLD_JOURNAL_KIND,
        transferId: transfer.id,
        effectiveAt: now,
        postings: [
          { accountId: wallet, currency, amountMinor: transfer.amount.minor },
          { accountId: pending, currency, amountMinor: -transfer.amount.minor },
        ],
        metadata: { workflowId, reason: 'new counterparty over the threshold (REQ-PAY-003)' },
      }, extraGuard);
    } catch (e) {
      // Refused under the sender's wallet lock (T-0544): the hold would overdraw it. The send ends here, nothing moved.
      await this.endRefused(transfer, workflowId, e, now);
      throw e;
    }
    return this.transfers.apply(transfer.id, 'hold', now, { journalId: journal.id, holdReleasesAt: new Date(now.getTime() + HOLD_MS), reason: 'new counterparty' });
  }

  /** Which first journal a send has, if any: the hold, or the settle of a send that did not wait. */
  async journalled(workflowId: string, db: SqlClient = this.db): Promise<'hold' | 'settle' | undefined> {
    const r = await db.query<{ idempotency_key: string }>('select idempotency_key from ledger.journal where idempotency_key in ($1, $2)', [holdKey(workflowId), settleKey(workflowId)]);
    const key = r.rows[0]?.idempotency_key;
    return key === undefined ? undefined : key === holdKey(workflowId) ? 'hold' : 'settle';
  }

  /** After a refusal under the lock the transfer ends `failed`, only while it is `submitted` with no journal. Other errors change nothing. */
  async endRefused(transfer: Transfer, workflowId: string, e: unknown, now: Date): Promise<void> {
    const failureCode = e instanceof RequestClosedError ? 'REQUEST_CLOSED' : e instanceof DomainError && (e.code === 'INSUFFICIENT_FUNDS' || e.code === 'LIMIT_EXCEEDED') ? e.code : undefined;
    if (!failureCode) return;
    const kept = new DomainError('IDEMPOTENCY_CONFLICT', 'The transfer is kept as it is');
    try {
      await this.transfers.apply(transfer.id, 'fail', now, {
        failureCode,
        reason: 'refused under the wallet lock',
        guard: async (tx, current) => {
          if (current.state !== 'submitted' || (await this.journalled(workflowId, tx))) throw kept;
        },
      });
    } catch (other) {
      if (other !== kept) throw other;
    }
  }

  /**
   * The journal that returned the hold to the sender; undefined while the hold stands. One posted by another, under its own key, no longer
   * counts once the release journal is posted: that release is finished.
   */
  private async returnedBy(workflowId: string, db: SqlClient = this.db): Promise<string | undefined> {
    const r = await db.query<{ id: string }>(
      `select r.id from ledger.journal h join ledger.journal r on r.reverses_id = h.id where h.idempotency_key = $1
          and (r.idempotency_key = $3 or not exists (select 1 from ledger.journal x where x.idempotency_key = $2))`,
      [holdKey(workflowId), releaseKey(workflowId), returnKey(workflowId)],
    );
    return r.rows[0]?.id;
  }

  /** True when the hold's money is back with the sender. */
  async holdReversed(workflowId: string): Promise<boolean> {
    return (await this.returnedBy(workflowId)) !== undefined;
  }

  /**
   * The guard of the journal that ends a hold, in its posting transaction (T-1994): under the lock of the transfer's row the send is still
   * held and the other end's journal is not posted. A `pending` send has its release journal, which answers before this guard. Lock order: the
   * transfer's row, then the balance rows; no other lock is taken.
   */
  endsOnce(transfer: Transfer, end: 'release' | 'cancel'): (tx: SqlClient) => Promise<void> {
    return async (tx) => {
      const state = (await tx.query<{ state: string }>('select state from ops.transfer where id = $1 for update', [transfer.id])).rows[0]?.state;
      if (end === 'release' && (await this.returnedBy(transfer.idempotencyKey, tx))) throw new DomainError('IDEMPOTENCY_CONFLICT', 'The hold was already returned to the sender');
      if (end === 'cancel' && (await tx.query('select 1 from ledger.journal where idempotency_key = $1', [releaseKey(transfer.idempotencyKey)])).rows.length > 0) throw new DomainError('IDEMPOTENCY_CONFLICT', 'The hold was already released to the recipient');
      if (state !== 'pending_hold') throw new DomainError('IDEMPOTENCY_CONFLICT', `Cannot ${end} a transfer that is ${state ?? 'missing'}`);
    };
  }

  /** The two hours passed: the reserved money goes to the recipient and the send settles. */
  async release(transfer: Transfer, workflowId: string, now: Date): Promise<Transfer> {
    if (transfer.state !== 'pending_hold' && transfer.state !== 'pending') throw new DomainError('IDEMPOTENCY_CONFLICT', `Cannot release a transfer that is ${transfer.state}`);
    if (transfer.state === 'pending_hold' && (!transfer.holdReleasesAt || Date.parse(transfer.holdReleasesAt) > now.getTime())) throw new DomainError('IDEMPOTENCY_CONFLICT', 'The hold has not expired yet');
    // Never pay out of money that went back to the sender: a cancel that reversed the hold and died, or one that raced the release.
    if (await this.holdReversed(workflowId)) throw new DomainError('IDEMPOTENCY_CONFLICT', 'The hold was already returned to the sender');
    const { currency } = transfer.amount;
    const pending = await this.accounts.memberAccount(transfer.fromPartyId!, 'pending', currency);
    const to = await this.accounts.memberAccount(transfer.toPartyId!, 'wallet', currency);
    const journal = await this.ledger.post({
      idempotencyKey: releaseKey(workflowId),
      kind: RELEASE_JOURNAL_KIND,
      transferId: transfer.id,
      effectiveAt: now,
      postings: [
        { accountId: pending, currency, amountMinor: transfer.amount.minor },
        { accountId: to, currency, amountMinor: -transfer.amount.minor },
      ],
      metadata: { workflowId, heldUntil: transfer.holdReleasesAt },
    }, this.endsOnce(transfer, 'release'));
    // A pending row already left its hold (a release that died before it settled): the journal above is the one already posted, and only the settle is left.
    const released = transfer.state === 'pending' ? transfer : await this.transfers.apply(transfer.id, 'release_hold', now, { reason: 'hold expired' });
    return this.transfers.apply(released.id, 'settle', now, { journalId: journal.id });
  }

  /**
   * The sender takes it back while it waits: the hold journal is reversed and the transfer cancelled, carrying both journals. Idempotent: a
   * hold already returned is only recorded, and a cancel that another run recorded meanwhile is the answer.
   */
  async cancel(transferId: string, partyId: string, now: Date): Promise<Transfer> {
    const t = await this.transfers.get(transferId);
    if (!t || !isLedgerSend(t) || t.fromPartyId !== partyId) throw new DomainError('NOT_FOUND', 'Transfer not found');
    if (t.state === 'cancelled') return t;
    if (t.state !== 'pending_hold') throw new DomainError('IDEMPOTENCY_CONFLICT', `Cannot cancel a transfer that is ${t.state}`);
    const guard = this.endsOnce(t, 'cancel');
    try {
      // A hold that is back already is only recorded: a journal is reversed once.
      const back = await this.returnedBy(t.idempotencyKey);
      const returned = back ?? (t.journalId ? (await this.ledger.reverse(t.journalId, returnKey(t.idempotencyKey), { guard })).id : undefined);
      return await this.transfers.apply(t.id, 'cancel', now, { reason: 'member cancelled', guard, ...(returned ? { reversalJournalId: returned } : {}) });
    } catch (e) {
      const found = await this.transfers.get(t.id);
      if (found?.state === 'cancelled') return found;
      throw e;
    }
  }
}
