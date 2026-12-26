// addon_order lifecycle (T-0701, REQ-MKT-001, SEQ-10): created → charged → fulfilling → fulfilled,
// or failed → refunded. Charging posts cost, price and commission to the ledger in one journal:
//   wallet            +price      (member pays)
//   addon_payable     −cost       (we owe the vendor)
//   fee_income        −(price − cost)   (commission; negative when a credit makes us subsidise)
// Given a $25 eSIM with $20 cost: addon_payable $20 and fee_income $5. Fulfilment is the
// AddonWorkflow's job through the port; failure refunds to source and restores the credit.
// The charge takes only what the wallet holds (T-2012): the balance is read under the wallet's lock, in the posting transaction. Short of it,
// nothing is posted and the order goes created → failed (INSUFFICIENT_FUNDS) → refunded, which gives the credit back. Lock order of the charge:
// the advisory `wallet:{id}` locks of the accounts it debits, in id order (the member's wallet, and fee_income when the credit is larger than
// the margin), the order's row, the balance rows in account-id order. `transition` takes the order's row alone, so nothing waits for a wallet's
// lock while it holds a row.
// Selling follows the flag of the item's provider (T-1830): a new order, and the charge of one still `created`. An order that is paid is answered,
// finished and refunded whatever the flag. A charge is reversed only while the member's account is not closed (T-1832): otherwise the order stays
// `failed` and one case is opened. A paid eSIM order is fulfilled by the worker (apps/worker/src/addons/fulfil.ts).
// A new order is never made at a higher price than the one it was asked at (T-2225): `expectedPrice`, or without it the price read at the start of
// the request. It is compared there and again in the transaction that uses the credit and writes the order; higher is QUOTE_EXPIRED, with nothing kept.
import { DomainError, money, uuidv7, type Currency, type Money } from '@zuz/domain';
import type { Market } from '@zuz/ports';
import { isPgError, PG, type Database, type SqlClient } from '../db.ts';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { MembershipRef } from '../billing/entitlements.ts';
import type { AccountService } from '../ledger/accounts.ts';
import type { PostgresLedger } from '../ledger/post.ts';
import { openCase } from '../ops/cases.ts';
import { enqueue } from '../transfers/outbox.ts';
import { noneClosed } from '../wallet/member-closed.ts';
import type { CreditService } from './credit.ts';
import { addonOnSale } from './provider-flag.ts';

/** An order is for 1 to 10 of one item; anything else (a fraction, zero, negative, a string) is a 422, never a 500 or a silent 1. */
export const MAX_ADDON_QUANTITY = 10;
export function parseQuantity(q: unknown): number {
  if (q === undefined) return 1;
  if (typeof q !== 'number' || !Number.isInteger(q) || q < 1 || q > MAX_ADDON_QUANTITY) throw new DomainError('VALIDATION_FAILED', `Quantity must be a whole number from 1 to ${MAX_ADDON_QUANTITY}`);
  return q;
}

/** The ops cases of an add-on order (T-1832), one per order: a purchase with no known outcome, and a refund held back from a closed account. */
export const ADDON_FULFILMENT_UNKNOWN_CASE = 'addon_fulfilment_unknown';
export const ADDON_REFUND_CLOSED_CASE = 'addon_refund_closed';

export type OrderState = 'created' | 'charged' | 'fulfilling' | 'fulfilled' | 'failed' | 'refunded';

export interface AddonOrder {
  id: string;
  idempotencyKey: string;
  memberPartyId: string;
  sku: string;
  kind: string;
  provider: string;
  quantity: number;
  state: OrderState;
  cost: Money;
  listPrice: Money;
  credit: Money;
  price: Money;
  chargeJournalId?: string;
  refundJournalId?: string;
  fulfilment?: Record<string, unknown>;
  failureCode?: string;
}

export interface CatalogueItem {
  sku: string;
  kind: 'esim' | 'insurance' | 'concierge';
  provider: string;
  vendorSku: string;
  title: string;
  attributes: Record<string, unknown>;
  cost: Money;
  price: Money;
  active: boolean;
}

const TRANSITIONS: Record<OrderState, OrderState[]> = {
  created: ['charged', 'failed'],
  charged: ['fulfilling', 'failed'],
  fulfilling: ['fulfilled', 'failed'],
  fulfilled: [],
  failed: ['refunded'],
  refunded: [],
};

interface Row {
  id: string;
  idempotency_key: string;
  member_party_id: string;
  sku: string;
  kind: string;
  provider: string;
  quantity: number;
  state: OrderState;
  cost_minor: string;
  price_minor: string;
  list_price_minor: string;
  credit_minor: string;
  currency: Currency;
  charge_journal_id: string | null;
  refund_journal_id: string | null;
  fulfilment: Record<string, unknown> | null;
  failure_code: string | null;
}

/** The order is not where a guarded step needs it: another request took it further. */
class MovedOn extends Error {}
/** The account a refund would go to is closed. */
class AccountClosed extends Error {}

const isShort = (e: unknown): e is DomainError => e instanceof DomainError && e.code === 'INSUFFICIENT_FUNDS';
const isConflict = (e: unknown): boolean => e instanceof DomainError && e.code === 'IDEMPOTENCY_CONFLICT';
const notEnough = (extra?: Record<string, unknown>): DomainError => new DomainError('INSUFFICIENT_FUNDS', 'Not enough in the wallet for this purchase', extra);
const chargeKey = (orderId: string): string => `addon:${orderId}:charge`;
const priceNow = (price: Money): DomainError => new DomainError('QUOTE_EXPIRED', 'The price changed; nothing was charged', { price: price.minor.toString(), currency: price.currency });
const isDearer = (e: unknown): boolean => e instanceof DomainError && e.code === 'QUOTE_EXPIRED';
const notDearer = (price: Money, asked: Money): void => {
  if (price.minor > asked.minor) throw priceNow(price);
};

export class AddonOrderService {
  private readonly db: Database;
  private readonly ledger: PostgresLedger;
  private readonly accounts: AccountService;
  private readonly credit: CreditService;
  private readonly flags: Pick<FeatureFlags, 'isOn'>;
  /** The market whose API this is: every row written carries it (T-0027). createApp always passes it. */
  private readonly market: Market;
  constructor(
    db: Database,
    ledger: PostgresLedger,
    accounts: AccountService,
    credit: CreditService,
    flags: Pick<FeatureFlags, 'isOn'>,
    market: Market = 'IL',
  ) {
    this.db = db;
    this.ledger = ledger;
    this.accounts = accounts;
    this.credit = credit;
    this.flags = flags;
    this.market = market;
  }

  async catalogueItem(sku: string, db: SqlClient = this.db): Promise<CatalogueItem | undefined> {
    const r = await db.query<{ sku: string; kind: CatalogueItem['kind']; provider: string; vendor_sku: string; title: string; attributes: Record<string, unknown>; cost_minor: string; price_minor: string; currency: Currency; active: boolean }>('select * from addons.catalogue_item where sku = $1', [sku]);
    const x = r.rows[0];
    return x ? { sku: x.sku, kind: x.kind, provider: x.provider, vendorSku: x.vendor_sku, title: x.title, attributes: x.attributes, cost: money(BigInt(x.cost_minor), x.currency), price: money(BigInt(x.price_minor), x.currency), active: x.active } : undefined;
  }

  /** createAddonOrder: prices from the catalogue, credit from entitlements, then charge. Idempotent by key. */
  async create(input: { idempotencyKey: string; memberPartyId: string; membership?: MembershipRef | undefined; sku: string; quantity?: number; disclosuresAcknowledged?: boolean; expectedPrice?: Money | undefined }, now: Date): Promise<AddonOrder> {
    const quantity = parseQuantity(input.quantity);
    const existing = await this.byKey(input.idempotencyKey);
    // An order the key already made but that never got its charge (a crash between the row and the charge) is charged on the replay.
    if (existing) return this.answer(this.sameRequest(existing, input.memberPartyId, input.sku, quantity), now);
    const item = await this.catalogueItem(input.sku);
    if (!item || !item.active) throw new DomainError('NOT_FOUND', 'Add-on not available');
    if (!(await addonOnSale(this.flags, item))) throw new DomainError('FEATURE_OFF', 'This add-on is not enabled');
    if (item.kind === 'esim' && quantity > 1) throw new DomainError('VALIDATION_FAILED', 'One eSIM per order');
    if (item.kind === 'insurance' && !input.disclosuresAcknowledged) throw new DomainError('VALIDATION_FAILED', 'Insurance disclosures must be acknowledged before payment (REQ-INSR-001)');
    const expected = input.expectedPrice;
    if (expected && (expected.minor < 0n || expected.currency !== item.price.currency)) throw new DomainError('VALIDATION_FAILED', `expectedPrice must be zero or more, in ${item.price.currency}`);
    // The price this order was asked at.
    let asked: Money;
    // Funds are checked on what the member would pay after credit, before the credit is spent and before an order row exists:
    // a refusal leaves nothing behind and a retry with the same key starts clean.
    try {
      const { price } = await this.credit.quote(input.membership, item, quantity, now);
      asked = expected ?? price;
      notDearer(price, asked);
      await this.assertFunds(input.memberPartyId, price);
    } catch (e) {
      // The same key, asked twice at once, may have made and charged its order since: that order is the answer.
      const twin = isShort(e) || isDearer(e) ? await this.byKey(input.idempotencyKey) : undefined;
      if (twin) return this.answer(this.sameRequest(twin, input.memberPartyId, input.sku, quantity), now);
      throw e;
    }
    const id = uuidv7(now);
    const cost = money(item.cost.minor * BigInt(quantity), item.cost.currency);
    try {
      // The credit's use and the order's row are one transaction (T-2173): an order that is not written uses no credit, and a credit used names its order.
      await this.db.transaction(async (tx) => {
        const q = await this.credit.apply(input.membership, item, quantity, id, now, tx);
        notDearer(q.price, asked);
        await tx.query(
          `insert into addons.addon_order (id, idempotency_key, member_party_id, sku, kind, provider, quantity, state, cost_minor, price_minor, list_price_minor, credit_minor, currency, created_at, updated_at, market)
           values ($1, $2, $3, $4, $5, $6, $7, 'created', $8, $9, $10, $11, $12, $13, $13, $14)`,
          [id, input.idempotencyKey, input.memberPartyId, item.sku, item.kind, item.provider, quantity, cost.minor.toString(), q.price.minor.toString(), q.listPrice.minor.toString(), q.credit.minor.toString(), item.price.currency, now, this.market],
        );
        await tx.query(`insert into addons.addon_order_event (order_id, from_state, to_state, at) values ($1, null, 'created', $2)`, [id, now]);
        await enqueue(tx, 'addon_order', id, 'addon_order.created', { sku: item.sku, kind: item.kind, price: q.price, credit: q.credit });
      });
    } catch (e) {
      // A transaction that committed but whose reply was lost leaves a real order under this attempt's id, its credit with it: carry on to the charge.
      if (!(await this.get(id))) {
        // A racing create with this key may have taken the credit or the key after our reads: the key's order is the answer.
        const taken = e instanceof DomainError && e.code === 'LIMIT_EXCEEDED';
        const raced = taken || isDearer(e) || isPgError(e, PG.UNIQUE_VIOLATION);
        const winner = raced ? await this.byKey(input.idempotencyKey) : undefined;
        if (winner) return this.answer(this.sameRequest(winner, input.memberPartyId, input.sku, quantity), now);
        // The credit went to another order between this write's quote and its use of it: the same answer, at the price now.
        if (taken) throw priceNow((await this.credit.quote(input.membership, item, quantity, now)).price);
        throw e;
      }
    }
    return this.charge(id, now);
  }

  /**
   * The answer of a key that has its order: one still `created` is charged when its charge is already posted (only the state moves) or its item is
   * on sale, and is otherwise answered as `created` (T-1830); one the wallet did not hold the price of (T-2012) is refused again,
   * after a step a stop left undone, and any other is answered as it stands.
   */
  private async answer(order: AddonOrder, now: Date, refusal = notEnough()): Promise<AddonOrder> {
    if (order.state === 'created') return (await this.postedCharge(order.id)) || (await addonOnSale(this.flags, order)) ? this.charge(order.id, now) : order;
    if (order.failureCode !== 'INSUFFICIENT_FUNDS' || order.chargeJournalId) return order;
    if (order.state === 'failed') {
      try {
        await this.refund(order.id, now, 'nothing was charged');
      } catch (e) {
        // Another request with the key finished it first.
        if (!isConflict(e) || (await this.must(order.id)).state !== 'refunded') throw e;
      }
    }
    throw refusal;
  }

  /** Ends an order whose price the wallet did not hold, unless another request has charged it: then its journal is there, or its state moved. */
  private async endShort(orderId: string, now: Date, e: DomainError): Promise<AddonOrder> {
    try {
      await this.transition(orderId, 'failed', now, {
        failureCode: 'INSUFFICIENT_FUNDS',
        reason: 'the wallet no longer held the price',
        guard: async (tx, state) => {
          if (state !== 'created' || (await tx.query('select 1 from ledger.journal where idempotency_key = $1', [chargeKey(orderId)])).rowCount > 0) throw new MovedOn();
        },
      });
    } catch (other) {
      if (!(other instanceof MovedOn) && !isConflict(other)) throw other;
    }
    return this.answer(await this.must(orderId), now, notEnough(e.extra));
  }

  /** A key names one request: the same member, sku and quantity. Anything else is another operation's key (409), never its order. */
  private sameRequest(order: AddonOrder, memberPartyId: string, sku: string, quantity: number): AddonOrder {
    if (order.memberPartyId !== memberPartyId || order.sku !== sku || order.quantity !== quantity) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This Idempotency-Key already names another operation');
    return order;
  }

  /** The wallet must hold the price (the same check P2P makes). An early answer before there is an order; the charge decides under the wallet's lock (T-2012). */
  private async assertFunds(memberPartyId: string, price: Money): Promise<void> {
    if (price.minor <= 0n) return;
    const purse = (await this.accounts.purses(memberPartyId)).find((p) => p.currency === price.currency);
    const available = purse?.available.minor ?? 0n;
    if (available < price.minor) throw notEnough({ available: available.toString(), currency: price.currency });
  }

  /** Posts the charge journal (REQ-MKT-001) while the wallet holds the price and the order is `created`. Idempotent on the order id. */
  async charge(orderId: string, now: Date): Promise<AddonOrder> {
    const o = await this.must(orderId);
    if (o.state !== 'created') return this.answer(o, now);
    // A charge already posted (a crash between the journal and the state) is not paid for twice, and the member is not refused for the
    // money that has already left their wallet: only the state moves.
    const posted = await this.postedCharge(o.id);
    let journalId = posted;
    if (!posted) {
      const wallet = await this.accounts.memberAccount(o.memberPartyId, 'wallet', o.price.currency);
      const payable = await this.accounts.systemAccount('addon_payable', o.price.currency);
      const feeIncome = await this.accounts.systemAccount('fee_income', o.price.currency);
      const commission = o.price.minor - o.cost.minor;
      const postings = [
        { accountId: wallet, currency: o.price.currency, amountMinor: o.price.minor },
        { accountId: payable, currency: o.price.currency, amountMinor: -o.cost.minor },
        { accountId: feeIncome, currency: o.price.currency, amountMinor: -commission },
      ].filter((p) => p.amountMinor !== 0n);
      if (postings.length >= 2) {
        try {
          journalId = (
            await this.ledger.postNoOverdraft(
              { idempotencyKey: chargeKey(o.id), kind: 'addon', postings, metadata: { orderId: o.id, sku: o.sku, listPriceMinor: o.listPrice.minor.toString(), creditMinor: o.credit.minor.toString() } },
              async (tx) => {
                const state = (await tx.query<{ state: OrderState }>('select state from addons.addon_order where id = $1 for update', [o.id])).rows[0]?.state;
                if (state !== 'created') throw new MovedOn();
              },
            )
          ).id;
        } catch (e) {
          if (isShort(e)) return this.endShort(o.id, now, e);
          if (e instanceof MovedOn) return this.answer(await this.must(o.id), now);
          throw e;
        }
      }
    }
    try {
      return await this.transition(o.id, 'charged', now, journalId ? { chargeJournalId: journalId } : {});
    } catch (e) {
      // Two callers charging the same order: the journal is keyed by the order, so the second finds it already charged.
      const now2 = await this.must(orderId);
      if (e instanceof DomainError && e.code === 'IDEMPOTENCY_CONFLICT' && now2.state !== 'created') return now2;
      throw e;
    }
  }

  /** The order's charge journal, when it is posted. */
  private async postedCharge(orderId: string): Promise<string | undefined> {
    return (await this.db.query<{ id: string }>('select id from ledger.journal where idempotency_key = $1', [chargeKey(orderId)])).rows[0]?.id;
  }

  /**
   * One step of the state machine, under the lock of the order's row; `guard` runs there before the order is written, and a throw writes nothing, the
   * guard's own writes included. With `tx` the step runs on the caller's transaction and commits or rolls back with it (T-1840).
   */
  async transition(orderId: string, to: OrderState, now: Date, extra: { chargeJournalId?: string; refundJournalId?: string; fulfilment?: Record<string, unknown>; failureCode?: string; reason?: string; guard?: (tx: SqlClient, state: OrderState) => Promise<void>; tx?: SqlClient } = {}): Promise<AddonOrder> {
    const step = async (tx: SqlClient): Promise<AddonOrder> => {
      const r = await tx.query<Row>('select * from addons.addon_order where id = $1 for update', [orderId]);
      const o = r.rows[0];
      if (!o) throw new DomainError('NOT_FOUND', 'Order not found');
      if (!TRANSITIONS[o.state].includes(to)) throw new DomainError('IDEMPOTENCY_CONFLICT', `Cannot move an order from ${o.state} to ${to}`);
      if (extra.guard) await extra.guard(tx, o.state);
      await tx.query(
        `update addons.addon_order set state = $2, charge_journal_id = coalesce($3, charge_journal_id), refund_journal_id = coalesce($4, refund_journal_id), fulfilment = coalesce($5, fulfilment), failure_code = coalesce($6, failure_code), updated_at = $7 where id = $1`,
        [orderId, to, extra.chargeJournalId ?? null, extra.refundJournalId ?? null, extra.fulfilment ? JSON.stringify(extra.fulfilment) : null, extra.failureCode ?? null, now],
      );
      await tx.query(`insert into addons.addon_order_event (order_id, from_state, to_state, reason, at) values ($1, $2, $3, $4, $5)`, [orderId, o.state, to, extra.reason ?? null, now]);
      await enqueue(tx, 'addon_order', orderId, `addon_order.${to}`, { from: o.state, ...(extra.failureCode ? { failureCode: extra.failureCode } : {}) });
      return (await this.get(orderId, tx))!;
    };
    return extra.tx ? step(extra.tx) : this.db.transaction(step);
  }

  /**
   * Failure after charge: reverse the charge journal (refund to source) and restore the credit (SEQ-10 compensation). The posting reads the member's
   * account `for share`: a closed one gets nothing posted, the order is answered still `failed`, and one case is opened. A reversal already posted is finished.
   */
  async refund(orderId: string, now: Date, reason: string): Promise<AddonOrder> {
    const o = await this.must(orderId);
    if (o.state !== 'failed') throw new DomainError('IDEMPOTENCY_CONFLICT', 'Only a failed order can be refunded');
    let refundJournalId: string | undefined;
    if (o.chargeJournalId) {
      try {
        refundJournalId = (
          await this.ledger.reverse(o.chargeJournalId, `addon:${o.id}:refund`, {
            guard: async (tx) => {
              if (!(await noneClosed(tx, [o.memberPartyId]))) throw new AccountClosed();
            },
          })
        ).id;
      } catch (e) {
        if (!(e instanceof AccountClosed)) throw e;
        await openCase(this.db, { kind: ADDON_REFUND_CLOSED_CASE, dedupeKey: `${ADDON_REFUND_CLOSED_CASE}:${o.id}`, severity: 'high', payload: { orderId: o.id, provider: o.provider }, now });
        return o;
      }
    }
    await this.restoreCredit(o.id);
    return this.transition(o.id, 'refunded', now, { ...(refundJournalId ? { refundJournalId } : {}), reason });
  }

  async get(id: string, db: SqlClient = this.db): Promise<AddonOrder | undefined> {
    const r = await db.query<Row>('select * from addons.addon_order where id = $1', [id]);
    return r.rows[0] ? toOrder(r.rows[0]) : undefined;
  }

  async byKey(key: string): Promise<AddonOrder | undefined> {
    const r = await this.db.query<Row>('select * from addons.addon_order where idempotency_key = $1', [key]);
    return r.rows[0] ? toOrder(r.rows[0]) : undefined;
  }

  private async must(id: string): Promise<AddonOrder> {
    const o = await this.get(id);
    if (!o) throw new DomainError('NOT_FOUND', 'Order not found');
    return o;
  }

  /** Credits are consumed with `addon:<orderId>`; a refund hands the units back with a negative consumption row (idempotent). */
  private async restoreCredit(orderId: string): Promise<void> {
    const units = await this.db.query<{ membership_id: string; amount: string; key: string; period_start: string }>(`select membership_id, amount::text as amount, key, period_start::text as period_start from billing.entitlement_consumption where idempotency_key = $1`, [`addon:${orderId}`]);
    const u = units.rows[0];
    if (!u) return;
    await this.db.transaction(async (tx) => {
      const inserted = await tx.query(`insert into billing.entitlement_consumption (idempotency_key, membership_id, key, amount, period_start) values ($1, $2, $3, $4, $5::date) on conflict do nothing returning 1`, [`addon:${orderId}:refund`, u.membership_id, u.key, (-BigInt(u.amount)).toString(), u.period_start]);
      if (inserted.rows.length === 0) return;
      await tx.query(`update billing.entitlement_usage set used = greatest(used - $3, 0), updated_at = now() where membership_id = $1 and key = $2 and period_start = $4::date`, [u.membership_id, u.key, u.amount, u.period_start]);
    });
  }
}

function toOrder(r: Row): AddonOrder {
  return {
    id: r.id,
    idempotencyKey: r.idempotency_key,
    memberPartyId: r.member_party_id,
    sku: r.sku,
    kind: r.kind,
    provider: r.provider,
    quantity: r.quantity,
    state: r.state,
    cost: money(BigInt(r.cost_minor), r.currency),
    listPrice: money(BigInt(r.list_price_minor), r.currency),
    credit: money(BigInt(r.credit_minor), r.currency),
    price: money(BigInt(r.price_minor), r.currency),
    ...(r.charge_journal_id ? { chargeJournalId: r.charge_journal_id } : {}),
    ...(r.refund_journal_id ? { refundJournalId: r.refund_journal_id } : {}),
    ...(r.fulfilment ? { fulfilment: r.fulfilment } : {}),
    ...(r.failure_code ? { failureCode: r.failure_code } : {}),
  };
}
