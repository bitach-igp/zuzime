// Entitlement credit at checkout (T-0711, REQ-ESIM-002): the monthly data credit applies
// automatically. Given a 5 GB credit, buying 5 GB costs $0. Partial credits cover the matching
// share; the remainder is charged. Consumption is idempotent on the order id and is written on the order's own transaction (T-2173).
import { money, type Money } from '@zuz/domain';
import type { SqlClient } from '../db.ts';
import type { EntitlementService, MembershipRef } from '../billing/entitlements.ts';

export interface CreditQuote {
  listPrice: Money;
  credit: Money;
  price: Money;
  /** Units the credit would consume (e.g. GB). */
  units: bigint;
  entitlementKey?: string;
}

export const ENTITLEMENT_BY_KIND: Readonly<Record<string, { key: string; attribute: string }>> = {
  esim: { key: 'esim.dataGb', attribute: 'dataGb' },
  concierge: { key: 'concierge.calls', attribute: 'calls' },
};

export class CreditService {
  private readonly entitlements: EntitlementService;
  constructor(entitlements: EntitlementService) {
    this.entitlements = entitlements;
  }

  /** What the member would pay now, without consuming anything. Read on `db` when a transaction is open. */
  async quote(m: MembershipRef | undefined, item: { kind: string; attributes: Record<string, unknown>; price: Money }, quantity: number, at: Date, db?: SqlClient): Promise<CreditQuote> {
    const listPrice = money(item.price.minor * BigInt(quantity), item.price.currency);
    const ent = ENTITLEMENT_BY_KIND[item.kind];
    const unitsPerItem = BigInt(Number(item.attributes[ent?.attribute ?? ''] ?? 0) | 0);
    if (!m || !ent || unitsPerItem <= 0n) return { listPrice, credit: money(0n, listPrice.currency), price: listPrice, units: 0n };
    const decision = await this.entitlements.can(m, ent.key, unitsPerItem * BigInt(quantity), at, db);
    const units = unitsPerItem * BigInt(quantity);
    const covered = decision.remaining >= units ? units : decision.remaining;
    // Credit covers the same share of the price as of the units.
    const credit = covered <= 0n ? 0n : (listPrice.minor * covered) / units;
    return { listPrice, credit: money(credit, listPrice.currency), price: money(listPrice.minor - credit, listPrice.currency), units: covered, entitlementKey: ent.key };
  }

  /**
   * Locks the credit in for an order (idempotent by order id), on the transaction `tx` that writes the order, so that both commit or neither does.
   * LIMIT_EXCEEDED must roll `tx` back (`EntitlementService.consume`). Returns the quote actually applied.
   */
  async apply(m: MembershipRef | undefined, item: { kind: string; attributes: Record<string, unknown>; price: Money }, quantity: number, orderId: string, at: Date, tx: SqlClient): Promise<CreditQuote> {
    const q = await this.quote(m, item, quantity, at, tx);
    if (m && q.entitlementKey && q.units > 0n) await this.entitlements.consume(m, q.entitlementKey, q.units, `addon:${orderId}`, at, tx);
    return q;
  }
}
