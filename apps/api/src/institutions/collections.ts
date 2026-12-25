// Collections (T-0606, REQ-INS-006): a member pays an institution's fee item from their purse. The
// payment is a transfer of kind 'fee', so it shows in the purse's activity and in monitoring like any
// other movement; the idempotency key of each attempt is `fee:{feeItemId}`, then `fee:{feeItemId}:2`
// and so on. Its one journal, wallet → the institution's own account (T-0613), is keyed `fee:{feeItemId}`
// whatever the attempt, so a fee is paid once, and it is tagged with the institution, the member and the
// fee item, so the monthly export reads it straight off the ledger. The journal is the fact: the fee
// item's status and the state of the transfer the journal names follow it, in one transaction, and a
// replay after a crash finishes whatever is left.
// The receipt number is derived from the journal, so the same payment always has the same receipt.
// The journal takes only what the purse holds (T-2012) for a fee that is still due and has no payment page, under an attempt that is still
// submitted: all of it is read under locks, in the posting transaction. A payment refused there posts nothing and ends its transfer `failed`
// before the member is answered; the fee can be paid again.
// A payment that stopped part way, with no one to call `pay` again, is finished by the worker's `finishStopped` (T-2104): with its journal as
// above, with none as a `failed` transfer.
// Lock order (T-2103): the wallet's advisory `wallet:{id}` lock, the transfer's row, the fee's row, the balance rows in account-id order.
// `collect` and `record` in `us-collections.ts` take the fee's row and none of the others after it.
// Staff list a month's collections for their institution. Descriptions and roster names are data.
// Of the fees still due the list shows the 500 oldest; their number and their totals are over all of them.
import { DomainError, money, toWire, type Currency } from '@zuz/domain';
import { assertNotRestricted } from '../auth/recovery.ts';
import { requireStepUp, type StepUpService } from '../auth/step-up.ts';
import type { FeatureFlags } from '../billing/capabilities.ts';
import { ok, requireIdempotencyKey, requirePrincipal, route, type Handler } from '../http.ts';
import { institutionStaff, type StaffOf } from './staff-role.ts';
import type { Database, SqlClient } from '../db.ts';
import type { AccountService } from '../ledger/accounts.ts';
import type { PostgresLedger } from '../ledger/post.ts';
import { enqueue } from '../transfers/outbox.ts';
import type { Transfer, TransferService } from '../transfers/service.ts';
import { errorClassOf } from '../events/store.ts';
import { MONTH } from './export.ts';

export const COLLECTIONS_FLAG = 'institutions.money';
export const FEE_JOURNAL_KIND = 'fee';
export const feeKey = (feeItemId: string): string => `fee:${feeItemId}`;
/** A payment whose transfer has not moved for this long has stopped. */
const STOPPED_AFTER_MS = 5 * 60_000;

/** What one `finishStopped` run did: counts only. `errors` counts the rows that failed, by error class. */
export interface StoppedFees {
  paid: number;
  stopped: number;
  errors: Record<string, number>;
}

/** `collection.paid` (T-1818): called in the transaction that marked the fee paid, and only when its update moved the row. */
export const feePaidEvent = (tx: SqlClient, institutionId: string, feeItemId: string): Promise<void> => enqueue(tx, 'fee_item', feeItemId, 'collection.paid', { institutionId, feeItemId, status: 'paid' });

export interface Receipt {
  receiptNumber: string;
  feeItemId: string;
  institutionId: string;
  institutionName: string;
  memberPartyId: string;
  description: string;
  amount: ReturnType<typeof toWire>;
  paidAt: string;
  journalId: string;
}

export interface FeeItemView {
  id: string;
  institutionId: string;
  institutionName: string;
  description: string;
  amount: ReturnType<typeof toWire>;
  status: 'due' | 'paid' | 'waived';
  dueAt: string;
  receipt?: Receipt;
}

/** How many fees still due the institution's list shows. */
const OWED_SHOWN = 500;

/** A fee item still due, for the institution's "who owes" list. Description and name are data. */
export interface OwedFee {
  feeItemId: string;
  memberName: string;
  description: string;
  amount: ReturnType<typeof toWire>;
  dueAt: string;
  /** The batch the fee was billed in (T-0629); absent on a fee made outside one. */
  batchId?: string;
  /** Present when the provider answered a payment page for the fee (T-0652). */
  usCollection?: true;
}

const sumByCurrency = (rows: readonly { amount_minor: string; currency: Currency }[]): ReturnType<typeof toWire>[] => {
  const totals = new Map<Currency, bigint>();
  for (const x of rows) totals.set(x.currency, (totals.get(x.currency) ?? 0n) + BigInt(x.amount_minor));
  return [...totals.entries()].map(([currency, minor]) => toWire(money(minor, currency)));
};

interface FeeRow {
  id: string;
  institution_id: string;
  institution_name: string;
  member_party_id: string;
  description: string;
  amount_minor: string;
  currency: Currency;
  status: 'due' | 'paid' | 'waived';
  due_at: string | Date;
}

interface FeeWithJournal extends FeeRow {
  journal_id: string | null;
  effective_at: string | Date | null;
}

/** What the receipt and the bookkeeping need of a journal: the posted journal, or the row read back by key. */
interface JournalRef {
  id: string;
  effectiveAt: string | Date;
  transferId?: string;
}

const FEE_COLUMNS = 'f.id, f.institution_id, i.name as institution_name, f.member_party_id, f.description, f.amount_minor::text, f.currency, f.status, f.due_at';

/**
 * "ZUZ-202611-7F3A9C1B2D4E": the month the journal posted and the last twelve hex digits of the journal
 * id. A uuidv7's leading digits are its timestamp, shared by every id minted in the same minute; the
 * tail is random, so two receipts in a month collide with odds of about one in 10^14.
 */
export function receiptNumber(journalId: string, effectiveAt: Date): string {
  const ym = effectiveAt.toISOString().slice(0, 7).replace('-', '');
  return `ZUZ-${ym}-${journalId.replaceAll('-', '').slice(-12).toUpperCase()}`;
}

const notEnough = (extra: Record<string, unknown> | undefined): DomainError => new DomainError('INSUFFICIENT_FUNDS', 'Not enough in the purse for this fee', extra);

/** Why the purse does not pay a fee with no journal, if it does not. */
function refusal(status: FeeRow['status'], hasPage: boolean): DomainError | undefined {
  const why = status === 'waived' ? 'This fee was waived' : hasPage ? 'This fee is collected through its payment page' : status === 'paid' ? 'This fee is marked paid without a payment on the ledger' : undefined;
  return why ? new DomainError('IDEMPOTENCY_CONFLICT', why) : undefined;
}

/** Thrown by a guard to leave a transfer as it is: nothing is written. */
const LEAVE = new Error('the transfer is left as it is');

export class CollectionsService {
  private readonly db: Database;
  private readonly ledger: PostgresLedger;
  private readonly accounts: AccountService;
  private readonly transfers: TransferService;
  private readonly flags: FeatureFlags;
  constructor(
    db: Database,
    ledger: PostgresLedger,
    accounts: AccountService,
    transfers: TransferService,
    flags: FeatureFlags,
  ) {
    this.db = db;
    this.ledger = ledger;
    this.accounts = accounts;
    this.transfers = transfers;
    this.flags = flags;
  }

  /** GET /fee-items: what the member owes and has paid; due first, soonest and smallest first. One query. */
  async listForMember(memberPartyId: string): Promise<{ items: FeeItemView[] }> {
    const r = await this.db.query<FeeWithJournal>(
      `select ${FEE_COLUMNS}, j.id as journal_id, j.effective_at
         from org.fee_item f join org.institution i on i.id = f.institution_id
         left join ledger.journal j on j.idempotency_key = 'fee:' || f.id::text
        where f.member_party_id = $1 order by (f.status = 'due') desc, f.due_at, f.amount_minor, f.id limit 200`,
      [memberPartyId],
    );
    return { items: r.rows.map((row) => this.view(row)) };
  }

  /** POST /fee-items/{id}/pay: the member's purse pays the institution; paid is final and idempotent. */
  async pay(memberPartyId: string, feeItemId: string, now: Date): Promise<Receipt> {
    if (!(await this.flags.isOn(COLLECTIONS_FLAG))) throw new DomainError('FEATURE_OFF', 'Institution payments are not enabled');
    const row = await this.fee(feeItemId);
    if (!row || row.member_party_id !== memberPartyId) throw new DomainError('NOT_FOUND', 'Fee item not found');
    // The journal is the fact. If it exists, the fee is paid, whatever the row says: finish the bookkeeping and answer.
    const posted = await this.journal(row.id);
    if (posted) return this.finish(row, posted, now);
    const closed = refusal(row.status, await this.hasPage(this.db, row.id));
    if (closed) throw closed;
    const amount = money(BigInt(row.amount_minor), row.currency);
    const purse = (await this.accounts.purses(memberPartyId)).find((p) => p.currency === amount.currency)!;
    if (purse.available.minor < amount.minor) {
      // This fee, paid twice at once, may have taken the amount since: then its receipt is the answer.
      const since = await this.journal(row.id);
      if (since) return this.finish(row, since, now);
      throw notEnough({ available: purse.available.minor.toString(), currency: amount.currency });
    }
    const transfer = await this.transfer(row, amount, now);
    const wallet = await this.accounts.memberAccount(memberPartyId, 'wallet', amount.currency);
    const master = await this.accounts.institutionAccount(row.institution_id, amount.currency);
    let refused: DomainError | undefined;
    /** In the posting transaction, under the wallet's lock: the attempt is still open and the fee still takes a purse payment. */
    const stillOwed = async (tx: SqlClient): Promise<void> => {
      const attempt = await tx.query<{ state: string }>('select state from ops.transfer where id = $1 for update', [transfer.id]);
      if (attempt.rows[0]?.state !== 'submitted') throw new DomainError('IDEMPOTENCY_CONFLICT', 'This payment attempt has ended: pay again');
      const fee = await tx.query<{ status: FeeRow['status'] }>('select status from org.fee_item where id = $1 for update', [row.id]);
      refused = refusal(fee.rows[0]!.status, await this.hasPage(tx, row.id));
      if (refused) throw refused;
    };
    let journal: JournalRef;
    try {
      journal = await this.ledger.postNoOverdraft(
        {
          idempotencyKey: feeKey(row.id),
          kind: FEE_JOURNAL_KIND,
          effectiveAt: now,
          transferId: transfer.id,
          postings: [
            { accountId: wallet, currency: amount.currency, amountMinor: amount.minor },
            { accountId: master, currency: amount.currency, amountMinor: -amount.minor },
          ],
          metadata: { institutionId: row.institution_id, memberPartyId, feeItemId: row.id, description: row.description },
        },
        stillOwed,
      );
    } catch (e) {
      // Only a refusal of this payment ends its attempt; any other error leaves it as it is.
      const answer = e instanceof DomainError && e.code === 'INSUFFICIENT_FUNDS' ? notEnough(e.extra) : e === refused ? refused : undefined;
      if (!answer) throw e;
      const since = await this.endRefused(transfer.id, row.id, answer.code, now);
      if (since) return this.finish(row, since, now);
      throw answer;
    }
    return this.finish(row, journal, now);
  }

  /** GET /institutions/{id}/collections: a month's paid fee items with the receipt each produced. */
  async listForInstitution(institutionId: string, month: string): Promise<{ month: string; items: (Receipt & { memberName: string })[]; total: ReturnType<typeof toWire>[]; owed: OwedFee[]; owedCount: number; owedTotal: ReturnType<typeof toWire>[] }> {
    const r = await this.db.query<FeeRow & { journal_id: string; effective_at: string | Date; member_name: string | null }>(
      `select ${FEE_COLUMNS}, j.id as journal_id, j.effective_at,
              (select m.member_name from org.member m where m.institution_id = f.institution_id and m.member_party_id = f.member_party_id order by m.updated_at desc limit 1) as member_name
         from org.fee_item f join org.institution i on i.id = f.institution_id
         join ledger.journal j on j.idempotency_key = 'fee:' || f.id::text
        where f.institution_id = $1 and to_char(j.effective_at at time zone 'UTC', 'YYYY-MM') = $2
        order by j.effective_at, j.id`,
      [institutionId, month],
    );
    const items = r.rows.map((x) => ({ ...this.toReceipt(x, x.journal_id, new Date(x.effective_at)), memberName: x.member_name ?? '' }));
    // Who still owes, whatever month the fee falls due in (T-0611): unpaid items, the oldest due first.
    // A payment page is known by the provider's id for it, which UsCollections keeps under 'fee_item_us_intent'.
    // One statement, so the rows, the count and the totals are of one moment. A currency's first row carries its total, also past the rows shown.
    const o = await this.db.query<FeeRow & { member_name: string | null; batch_id: string | null; us_page: boolean; n: number; currency_n: number; owed_count: number; currency_minor: string }>(
      `select f.*,
              exists (select 1 from ops.external_ref x where x.entity_type = 'fee_item_us_intent' and x.entity_id = f.id) as us_page,
              (select m.member_name from org.member m where m.institution_id = f.institution_id and m.member_party_id = f.member_party_id order by m.updated_at desc limit 1) as member_name
         from (select ${FEE_COLUMNS}, f.batch_id,
                      (row_number() over (order by f.due_at, f.id))::int as n,
                      (row_number() over (partition by f.currency order by f.due_at, f.id))::int as currency_n,
                      (count(*) over ())::int as owed_count,
                      (sum(f.amount_minor) over (partition by f.currency))::text as currency_minor
                 from org.fee_item f join org.institution i on i.id = f.institution_id
                where f.institution_id = $1 and f.status = 'due') f
        where f.n <= $2 or f.currency_n = 1
        order by f.n`,
      [institutionId, OWED_SHOWN],
    );
    const owed: OwedFee[] = o.rows.filter((x) => x.n <= OWED_SHOWN).map((x) => ({ feeItemId: x.id, memberName: x.member_name ?? '', description: x.description, amount: toWire(money(BigInt(x.amount_minor), x.currency)), dueAt: new Date(x.due_at).toISOString().slice(0, 10), ...(x.batch_id ? { batchId: x.batch_id } : {}), ...(x.us_page ? { usCollection: true as const } : {}) }));
    const owedTotal = o.rows.filter((x) => x.currency_n === 1).map((x) => toWire(money(BigInt(x.currency_minor), x.currency)));
    return { month, items, total: sumByCurrency(r.rows), owed, owedCount: o.rows[0]?.owed_count ?? 0, owedTotal };
  }

  /**
   * This market's fee transfers still `created` or `submitted` that have not moved for five minutes, oldest first. One whose journal is posted
   * is finished as `pay` finishes it; one with none ends `failed` with `PAYMENT_STOPPED`, and the fee can be paid again. It posts no journal,
   * so it reads no flag.
   */
  async finishStopped(now: Date, limit = 100): Promise<StoppedFees> {
    const rows = await this.db.query<{ id: string }>(
      `select id from ops.transfer where market = $1 and kind = 'fee' and state in ('created', 'submitted') and updated_at <= $2 order by updated_at, id limit $3`,
      [this.transfers.market, new Date(now.getTime() - STOPPED_AFTER_MS), limit],
    );
    const out: StoppedFees = { paid: 0, stopped: 0, errors: {} };
    for (const { id } of rows.rows) {
      try {
        const posted = await this.journalOf(id);
        if (posted) {
          await this.finish((await this.fee(posted.feeItemId))!, posted, now);
          out.paid += 1;
        } else if (await this.endStopped(id, now)) out.stopped += 1;
      } catch (e) {
        const cls = errorClassOf(e);
        out.errors[cls] = (out.errors[cls] ?? 0) + 1;
      }
    }
    return out;
  }

  /**
   * The transfer of this payment: the first attempt that is not `failed`, created and submitted once, found again on a replay.
   * A transfer under an attempt's key that is not this member's fee payment is not used.
   */
  private async transfer(row: FeeRow, amount: ReturnType<typeof money>, now: Date): Promise<Transfer> {
    for (let attempt = 1; ; attempt += 1) {
      const idempotencyKey = attempt === 1 ? feeKey(row.id) : `${feeKey(row.id)}:${attempt}`;
      const t = await this.transfers.create({ idempotencyKey, kind: 'fee', fromPartyId: row.member_party_id, amount }, now);
      if (t.kind !== 'fee' || t.fromPartyId !== row.member_party_id || t.state === 'failed') continue;
      if (t.state !== 'created') return t;
      try {
        return await this.transfers.apply(t.id, 'submit', now);
      } catch (e) {
        // The same fee, paid twice at once: the other request submitted it first, and may have settled it. The journal's key keeps it paid once.
        const cur = await this.transfers.get(t.id);
        if (cur?.state !== 'submitted' && cur?.state !== 'settled') throw e;
        return cur;
      }
    }
  }

  /**
   * Ends the attempt of a refused payment, under its row's lock, while it is `submitted` and the fee has no journal. A posting holds that lock
   * until it commits, so its journal is seen here. Answers the fee's journal if there is one by then.
   */
  private async endRefused(transferId: string, feeItemId: string, failureCode: string, now: Date): Promise<JournalRef | undefined> {
    const guard = async (tx: SqlClient, t: Transfer): Promise<void> => {
      if (t.state !== 'submitted' || (await this.journal(feeItemId, tx))) throw LEAVE;
    };
    await this.transfers.apply(transferId, 'fail', now, { failureCode, reason: 'fee payment refused', guard }).catch((e: unknown) => {
      if (e !== LEAVE) throw e;
    });
    return this.journal(feeItemId);
  }

  /**
   * Ends a stopped attempt under its row's lock, while it is `created` or `submitted` and no journal names it. A posting holds that lock until it
   * commits, so its journal is seen here. Answers whether this call ended it.
   */
  private async endStopped(transferId: string, now: Date): Promise<boolean> {
    const guard = async (tx: SqlClient, t: Transfer): Promise<void> => {
      if ((t.state !== 'created' && t.state !== 'submitted') || (await this.journalOf(t.id, tx))) throw LEAVE;
    };
    try {
      await this.transfers.apply(transferId, 'fail', now, { failureCode: 'PAYMENT_STOPPED', reason: 'fee payment stopped', guard });
      return true;
    } catch (e) {
      if (e !== LEAVE) throw e;
      return false;
    }
  }

  /**
   * After the journal exists: settle the transfer it names, mark the fee paid and write `collection.paid`, in one transaction, whatever a crash
   * left undone, then the receipt. A journal with no transfer, or whose transfer is not open, marks the fee all the same.
   */
  private async finish(row: FeeRow, journal: JournalRef, now: Date): Promise<Receipt> {
    // The journal has taken the money, so any status but `paid` becomes `paid`. Of two callers at once, the one whose update moves the row writes the event.
    const markPaid = async (tx: SqlClient): Promise<void> => {
      const moved = await tx.query(`update org.fee_item set status = 'paid' where id = $1 and status <> 'paid'`, [row.id]);
      if (moved.rowCount > 0) await feePaidEvent(tx, row.institution_id, row.id);
    };
    let settled = false;
    if (journal.transferId) {
      const guard = async (tx: SqlClient, t: Transfer): Promise<void> => {
        // Settled already, by an earlier call or by the same fee paid twice at once.
        if (t.state !== 'submitted' && t.state !== 'pending') throw LEAVE;
        await markPaid(tx);
      };
      try {
        await this.transfers.apply(journal.transferId, 'settle', now, { journalId: journal.id, guard });
        settled = true;
      } catch (e) {
        if (e !== LEAVE) throw e;
      }
    }
    if (!settled && row.status !== 'paid') await this.db.transaction(markPaid);
    return this.toReceipt(row, journal.id, new Date(journal.effectiveAt));
  }

  private async journal(feeItemId: string, db: SqlClient = this.db): Promise<JournalRef | undefined> {
    const j = await db.query<{ id: string; effective_at: string | Date; transfer_id: string | null }>('select id, effective_at, transfer_id from ledger.journal where idempotency_key = $1', [feeKey(feeItemId)]);
    const row = j.rows[0];
    return row ? { id: row.id, effectiveAt: row.effective_at, ...(row.transfer_id ? { transferId: row.transfer_id } : {}) } : undefined;
  }

  /** The fee journal that names this transfer, and the fee it paid (its key is `fee:{feeItemId}`). */
  private async journalOf(transferId: string, db: SqlClient = this.db): Promise<(JournalRef & { feeItemId: string }) | undefined> {
    const j = await db.query<{ id: string; effective_at: string | Date; idempotency_key: string }>('select id, effective_at, idempotency_key from ledger.journal where transfer_id = $1 and reverses_id is null', [transferId]);
    const row = j.rows[0];
    return row ? { id: row.id, effectiveAt: row.effective_at, transferId, feeItemId: row.idempotency_key.slice(feeKey('').length) } : undefined;
  }

  /** Collected on the provider's payment page (T-0652): the purse does not pay it too. */
  private async hasPage(db: SqlClient, feeItemId: string): Promise<boolean> {
    return (await db.query('select 1 from org.fee_us_collect where fee_item_id = $1', [feeItemId])).rows.length > 0;
  }

  private async fee(id: string): Promise<FeeRow | undefined> {
    const r = await this.db.query<FeeRow>(`select ${FEE_COLUMNS} from org.fee_item f join org.institution i on i.id = f.institution_id where f.id = $1`, [id]);
    return r.rows[0];
  }

  private toReceipt(row: FeeRow, journalId: string, effectiveAt: Date): Receipt {
    return { receiptNumber: receiptNumber(journalId, effectiveAt), feeItemId: row.id, institutionId: row.institution_id, institutionName: row.institution_name, memberPartyId: row.member_party_id, description: row.description, amount: toWire(money(BigInt(row.amount_minor), row.currency)), paidAt: effectiveAt.toISOString(), journalId };
  }

  private view(row: FeeWithJournal): FeeItemView {
    const receipt = row.journal_id && row.effective_at ? this.toReceipt(row, row.journal_id, new Date(row.effective_at)) : undefined;
    // A journal makes a fee paid even when a crash left the row behind; the next pay() call catches the row up.
    const status = receipt ? 'paid' : row.status;
    return { id: row.id, institutionId: row.institution_id, institutionName: row.institution_name, description: row.description, amount: toWire(money(BigInt(row.amount_minor), row.currency)), status, dueAt: new Date(row.due_at).toISOString().slice(0, 10), ...(receipt ? { receipt } : {}) };
  }
}

/** /fee-items for members; /institutions/{id}/collections for the institution's staff. */
export function collectionsHandlers(collections: CollectionsService, stepUp: StepUpService, staffOf: StaffOf): Record<string, Handler> {
  return {
    listFeeItems: route(async (req) => ok(await collections.listForMember(requirePrincipal(req).partyId))),
    payFeeItem: route(async (req) => {
      const p = requirePrincipal(req);
      await requireStepUp(stepUp, req);
      assertNotRestricted(p, 'p2p_send', req.now);
      requireIdempotencyKey(req);
      return ok(await collections.pay(p.partyId, req.params['id'] ?? '', req.now));
    }),
    listCollections: route(async (req) => {
      const { staff } = await institutionStaff(req, staffOf);
      const institutionId = req.params['id'] ?? '';
      if (staff?.institutionId !== institutionId) throw new DomainError('FORBIDDEN', 'Not staff of this institution');
      const month = String(req.query['month'] ?? '');
      if (!MONTH.test(month)) throw new DomainError('VALIDATION_FAILED', 'month must be YYYY-MM');
      return ok(await collections.listForInstitution(institutionId, month));
    }),
  };
}
