// /catalogue and /addon-orders (T-0542, REQ-MKT-001, REQ-ESIM-001, REQ-INSR-001). An order needs a fresh step-up, then the
// Idempotency-Key that names it. The catalogue lists what a new order may buy: an active item whose flag is on (T-1830). An item the member's
// plan credit covers says what an order of one would charge now, by the quote the order itself uses (T-1835, REQ-ESIM-002). The two reads
// of a member's own orders need the bearer alone and follow no flag (T-1834).
import { DomainError, fromWire, money, toWire, type Money } from '@zuz/domain';
import { requireStepUp, type StepUpService } from '../auth/step-up.ts';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { MembershipService } from '../billing/memberships.ts';
import type { Database } from '../db.ts';
import { ok, requireIdempotencyKey, requirePrincipal, route, type Handler } from '../http.ts';
import type { CreditService } from './credit.ts';
import { AddonOrderReads } from './order-reads.ts';
import type { AddonOrderService } from './orders.ts';
import { addonOnSale } from './provider-flag.ts';

/** The body's `expectedPrice` (T-2225) as Money; whether it fits the item is the order's to judge. */
function parseExpectedPrice(v: unknown): Money {
  try {
    const w = v as { minor: string; currency: string };
    if (typeof w.minor === 'string') return fromWire(w);
  } catch {
    // The answer below.
  }
  throw new DomainError('VALIDATION_FAILED', 'expectedPrice must be { minor, currency } in USD or ILS');
}

export function addonHandlers({ db, orders, memberships, credit, stepUp, flags }: { db: Database; orders: AddonOrderService; memberships: MembershipService; credit: Pick<CreditService, 'quote'>; stepUp: StepUpService; flags: Pick<FeatureFlags, 'isOn'> }): Record<string, Handler> {
  const reads = new AddonOrderReads(db);
  return {
    listCatalogue: route(async (req) => {
      const p = requirePrincipal(req);
      // Asked per kind and provider before the page is cut, so an item that is off takes no place on it.
      const sold: { kind: string; provider: string }[] = [];
      for (const x of (await db.query<{ kind: string; provider: string }>('select distinct kind, provider from addons.catalogue_item where active')).rows) if (await addonOnSale(flags, x)) sold.push(x);
      const r = await db.query<{ sku: string; kind: string; title: string; price_minor: string; currency: 'USD' | 'ILS'; attributes: Record<string, unknown> }>(`select sku, kind, title, price_minor::text as price_minor, currency, attributes from addons.catalogue_item where active and (kind, provider) in (select * from unnest($1::text[], $2::text[])) order by kind, sku limit 100`, [sold.map((x) => x.kind), sold.map((x) => x.provider)]);
      const membership = await memberships.forMember(p.partyId);
      const items = [];
      for (const x of r.rows) {
        const price = money(BigInt(x.price_minor), x.currency);
        // A quote reads and consumes nothing.
        const q = await credit.quote(membership, { kind: x.kind, attributes: x.attributes, price }, 1, req.now);
        items.push({ sku: x.sku, kind: x.kind, title: x.title, price: toWire(price), ...(q.units > 0n ? { creditApplies: true, priceAfterCredit: toWire(q.price) } : {}), ...(x.attributes['disclosures'] ? { disclosures: x.attributes['disclosures'] } : {}) });
      }
      return ok({ items });
    }),
    listAddonOrders: route(async (req) => {
      const p = requirePrincipal(req);
      return ok(await reads.list(p.partyId, { kind: req.query['kind'], cursor: req.query['cursor'] }));
    }),
    getAddonOrder: route(async (req) => {
      const p = requirePrincipal(req);
      return { status: 200, headers: { 'cache-control': 'no-store' }, body: await reads.get(p.partyId, req.params['id'] ?? '') };
    }),
    createAddonOrder: route(async (req) => {
      const p = requirePrincipal(req);
      await requireStepUp(stepUp, req);
      const b = req.body as { sku: string; quantity?: number; disclosuresAcknowledged?: boolean; expectedPrice?: unknown };
      const expectedPrice = b.expectedPrice === undefined ? undefined : parseExpectedPrice(b.expectedPrice);
      const membership = await memberships.forMember(p.partyId);
      const order = await orders.create({ idempotencyKey: requireIdempotencyKey(req), memberPartyId: p.partyId, membership, sku: b.sku, ...(b.quantity !== undefined ? { quantity: b.quantity } : {}), ...(b.disclosuresAcknowledged !== undefined ? { disclosuresAcknowledged: b.disclosuresAcknowledged } : {}), ...(expectedPrice ? { expectedPrice } : {}) }, req.now);
      return { status: 201, body: { id: order.id, sku: order.sku, state: order.state, price: toWire(order.price), creditApplied: toWire(order.credit), ...(order.fulfilment ? { fulfilment: order.fulfilment } : {}) } };
    }),
  };
}
