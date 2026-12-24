// eSIM fulfilment (T-1832, REQ-MKT-001, REQ-ESIM-001, SEQ-10): a paid eSIM order ends `fulfilled`, or `failed` and refunded, with one vendor
// purchase at most. The claim (the order moves to `fulfilling` and a write-once marker records the time) is committed before the vendor is asked, and
// only the run that wrote the marker asks. A refusal is refunded. A purchase with no known outcome is never asked again and never refunded here: it
// stays `fulfilling` with a case for staff. Buying follows the provider's flag (T-1830); refunds and cases run whatever it says.
// The report is counts only and nothing is logged: an error's text may quote what the vendor sold.
import { ADDON_FULFILMENT_UNKNOWN_CASE, ADDON_REFUND_CLOSED_CASE, type AddonOrder, type AddonOrderService, type OrderState } from '@zuz/api/addons/orders';
import { addonOnSale } from '@zuz/api/addons/provider-flag';
import type { FeatureFlags } from '@zuz/api/billing/capabilities';
import type { Database, SqlClient } from '@zuz/api/db';
import { openCase } from '@zuz/api/ops/cases';
import { linkRef } from '@zuz/api/ops/external-ref';
import { getMarker, putMarker } from '@zuz/api/ops/workflow-marker';
import { DomainError } from '@zuz/domain';
import { EsimError, type EsimOrder, type EsimPort, type Market } from '@zuz/ports';

/** The marker of the one purchase an order may ask for; its value is when the order was claimed. */
const PURCHASE_ATTEMPT = 'addon_purchase_attempt';
/** A claim older than this on an order still `fulfilling` is a run that ended without an answer; a younger one is a purchase in flight. */
const IN_FLIGHT_MS = 10 * 60_000;
/** A paid order nobody claimed within this long of being placed is refunded. */
const UNCLAIMED_MS = 24 * 60 * 60_000;

export interface FulfilReport {
  bought: number;
  refunded: number;
  /** Cases this run opened. */
  cases: number;
  /** Orders left as they are: the flag is off, a purchase is in flight, staff have the case, or another run took the step. */
  skipped: number;
  errors: number;
}

interface Due {
  id: string;
  created_at: string | Date;
  charge_journal_id: string | null;
  /** The order has a case already. */
  parked: boolean;
}

/** The order is not in the state this step was decided on. */
class Taken extends Error {}

export class EsimFulfiller {
  private readonly db: Database;
  private readonly orders: AddonOrderService;
  /** The eSIM port bound for this market, and the provider it is. */
  private readonly esim: { provider: string; port: EsimPort };
  private readonly flags: Pick<FeatureFlags, 'isOn'>;
  private readonly market: Market;
  constructor(db: Database, orders: AddonOrderService, esim: { provider: string; port: EsimPort }, flags: Pick<FeatureFlags, 'isOn'>, market: Market) {
    this.db = db;
    this.orders = orders;
    this.esim = esim;
    this.flags = flags;
    this.market = market;
  }

  /** This market's paid eSIM orders that are not finished, oldest first and those with a case last, so that they never fill the limit. Each on its own. */
  async run(now: Date, limit = 100): Promise<FulfilReport> {
    // The time as this run goes on: a claim made late in a long run must not look old to another.
    const began = performance.now();
    const clock = (): Date => new Date(now.getTime() + (performance.now() - began));
    const due = await this.db.query<Due>(
      `select o.id::text as id, o.created_at, j.id::text as charge_journal_id,
              exists (select 1 from ops.case c where c.dedupe_key in ($3::text || ':' || o.id::text, $4::text || ':' || o.id::text)) as parked
         from addons.addon_order o
         left join ledger.journal j on o.state = 'created' and j.idempotency_key = 'addon:' || o.id::text || ':charge'
        where o.kind = 'esim' and o.market = $1 and (o.state in ('charged', 'fulfilling', 'failed') or (o.state = 'created' and j.id is not null))
        order by parked, o.created_at, o.id
        limit $2`,
      [this.market, limit, ADDON_FULFILMENT_UNKNOWN_CASE, ADDON_REFUND_CLOSED_CASE],
    );
    const report: FulfilReport = { bought: 0, refunded: 0, cases: 0, skipped: 0, errors: 0 };
    for (const d of due.rows) {
      try {
        report[await this.handle(d, now, clock)] += 1;
      } catch {
        report.errors += 1;
      }
    }
    return report;
  }

  private async handle(due: Due, now: Date, clock: () => Date): Promise<Exclude<keyof FulfilReport, 'errors'>> {
    let order = await this.orders.get(due.id);
    // The charge of a `created` order here is posted already: only the state moves.
    if (order?.state === 'created' && due.charge_journal_id) order = await this.step(order.id, 'created', 'charged', now, { chargeJournalId: due.charge_journal_id });
    if (order?.state === 'failed') return this.refund(order, due.parked, now);
    if (order?.state === 'fulfilling') {
      const attemptedAt = await getMarker(this.db, PURCHASE_ATTEMPT, order.id);
      if (!attemptedAt || now.getTime() - Date.parse(attemptedAt) <= IN_FLIGHT_MS) return 'skipped';
      return this.unknown(order, await this.vendorSku(order), attemptedAt, now);
    }
    if (order?.state !== 'charged') return 'skipped';
    // What is never bought: the port buys one eSIM a call, from the provider bound here, and only while the order is fresh.
    if (order.quantity > 1) return this.decline(order, 'ESIM_QUANTITY', now);
    if (order.provider !== this.esim.provider) return this.decline(order, 'ESIM_PROVIDER_NOT_BOUND', now);
    if (now.getTime() - new Date(due.created_at).getTime() > UNCLAIMED_MS && !(await getMarker(this.db, PURCHASE_ATTEMPT, order.id))) return this.decline(order, 'ESIM_NOT_BOUGHT_IN_TIME', now);
    if (!(await addonOnSale(this.flags, order))) return 'skipped';
    return this.buy(order.id, await this.vendorSku(order), now, clock);
  }

  private async buy(orderId: string, vendorSku: string, now: Date, clock: () => Date): Promise<Exclude<keyof FulfilReport, 'errors'>> {
    const attemptedAt = clock().toISOString();
    const order = await this.step(orderId, 'charged', 'fulfilling', now, {
      guard: async (tx) => {
        if (!(await putMarker(tx, { kind: PURCHASE_ATTEMPT, subjectId: orderId, value: attemptedAt }))) throw new Taken();
      },
    });
    if (!order) return 'skipped';
    let bought: EsimOrder;
    try {
      bought = await this.esim.port.order(vendorSku, `addon:${order.id}:0`);
    } catch (e) {
      if (!(e instanceof EsimError) || e.outcome !== 'refused') return this.unknown(order, vendorSku, attemptedAt, now);
      const failed = await this.step(order.id, 'fulfilling', 'failed', now, { failureCode: e.code, reason: 'the vendor refused the purchase' });
      if (!failed) throw new Taken();
      return this.refund(failed, false, now);
    }
    const done = await this.step(order.id, 'fulfilling', 'fulfilled', now, {
      fulfilment: { iccid: bought.iccid, lpa: bought.lpa, installUrl: bought.installUrl },
      // An order is fulfilled only with its own vendor id linked: an id another order holds leaves this one `fulfilling`, for its case.
      guard: async (tx) => {
        if (!(await linkRef(tx, { entityType: 'addon_order', entityId: order.id, provider: order.provider, externalId: bought.orderId }))) throw new Error('The vendor order id is linked already');
      },
    });
    // Bought, and the order is no longer this run's to finish: that is for a person to see.
    if (!done) throw new Taken();
    return 'bought';
  }

  /** One transition from the state it was decided on; `undefined` when the order is no longer there. */
  private async step(orderId: string, from: OrderState, to: OrderState, now: Date, extra: { chargeJournalId?: string; fulfilment?: Record<string, unknown>; failureCode?: string; reason?: string; guard?: (tx: SqlClient) => Promise<void> }): Promise<AddonOrder | undefined> {
    const { guard, ...rest } = extra;
    try {
      return await this.orders.transition(orderId, to, now, {
        ...rest,
        guard: async (tx, state) => {
          if (state !== from) throw new Taken();
          await guard?.(tx);
        },
      });
    } catch (e) {
      if (e instanceof Taken || isConflict(e)) return undefined;
      throw e;
    }
  }

  private async decline(order: AddonOrder, failureCode: string, now: Date): Promise<Exclude<keyof FulfilReport, 'errors'>> {
    const failed = await this.step(order.id, 'charged', 'failed', now, { failureCode, reason: 'not bought' });
    return failed ? this.refund(failed, false, now) : 'skipped';
  }

  /** Finishes the refund of a failed order, under the order's own keys; a closed account leaves it `failed` with a case. */
  private async refund(order: AddonOrder, parked: boolean, now: Date): Promise<Exclude<keyof FulfilReport, 'errors'>> {
    try {
      const after = await this.orders.refund(order.id, now, 'the eSIM was not delivered');
      if (after.state === 'refunded') return 'refunded';
      return parked ? 'skipped' : 'cases';
    } catch (e) {
      // Another run finished it first.
      if (isConflict(e) && (await this.orders.get(order.id))?.state === 'refunded') return 'skipped';
      throw e;
    }
  }

  private async unknown(order: AddonOrder, vendorSku: string, attemptedAt: string, now: Date): Promise<Exclude<keyof FulfilReport, 'errors'>> {
    const opened = await openCase(this.db, { kind: ADDON_FULFILMENT_UNKNOWN_CASE, dedupeKey: `${ADDON_FULFILMENT_UNKNOWN_CASE}:${order.id}`, severity: 'high', payload: { orderId: order.id, provider: order.provider, vendorSku, attemptedAt }, now });
    return opened ? 'cases' : 'skipped';
  }

  private async vendorSku(order: AddonOrder): Promise<string> {
    const item = await this.orders.catalogueItem(order.sku);
    if (!item) throw new DomainError('NOT_FOUND', 'Catalogue item not found');
    return item.vendorSku;
  }
}

const isConflict = (e: unknown): boolean => e instanceof DomainError && e.code === 'IDEMPOTENCY_CONFLICT';
