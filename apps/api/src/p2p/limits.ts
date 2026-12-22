// P2P limits (T-0505, REQ-PAY-002): a send is allowed up to the lower of two monthly caps, the plan's
// `p2p.monthlySendMinor` entitlement (when the plan names one, on an active membership) and the member's
// risk tier (ops.risk_tier, 'new' when unset, with limits per tier and currency in ops.risk_limit).
// Risk usage is the sum of this month's sends on both rails that did not fail, so nothing drifts: ledger sends
// (`p2p` transfers with both parties) and per-diem sends (`ops.per_diem_send`, T-1731). LIMIT_EXCEEDED carries
// the remaining amount and which cap bound it.
import { DomainError, money, type Currency, type Money } from '@zuz/domain';
import type { EntitlementService, MembershipRef } from '../billing/entitlements.ts';
import type { MembershipService } from '../billing/memberships.ts';
import type { PlanService } from '../billing/plans.ts';
import type { Database, SqlClient } from '../db.ts';

export const P2P_ENTITLEMENT = 'p2p.monthlySendMinor';
export type RiskTier = 'new' | 'standard' | 'trusted';
export const DEFAULT_TIER: RiskTier = 'new';

/**
 * A member's use of the month, one number for both rails ($1 party, $2 currency, $3 the month's start). A send counts once: the ledger's by its
 * two-party transfer, a per-diem send by its own row while it is held, started or settled. A per-diem move's legs have one party and are left out.
 * `upTo` narrows the ledger part only.
 */
const usedSql = (upTo = ''): string =>
  `select (
     coalesce((select sum(amount_minor) from ops.transfer
                where kind = 'p2p' and from_party_id = $1 and to_party_id is not null and currency = $2 and created_at >= $3 and state not in ('failed','cancelled','reversed')${upTo}), 0)
   + coalesce((select sum(amount_minor) from ops.per_diem_send
                where from_party_id = $1 and currency = $2::text and created_at >= $3 and state in ('held','started','settled')), 0)
   )::text as used`;

const monthStart = (now: Date): Date => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));

/**
 * Held to the end of the caller's transaction: a member's two rails are judged one after the other, so each sees what the other recorded. Taken
 * after the wallet lock on the ledger and after the key lock on the per-diem rail, always before the plan's usage row (the order: per-diem-send-store.ts).
 * The approval of a risk tier change takes it too, after the member's account row and the proposal (risk-tier-change.ts).
 */
export const lockMemberLimit = async (tx: SqlClient, partyId: string): Promise<void> => {
  await tx.query(`select pg_advisory_xact_lock(hashtextextended('member-send-limit:' || $1::text, 0))`, [partyId]);
};

/** The plan counter's refusal in the shape of a send's refusal. */
function asSendRefusal(e: unknown, currency: Currency): unknown {
  if (!(e instanceof DomainError && e.code === 'LIMIT_EXCEEDED')) return e;
  return new DomainError('LIMIT_EXCEEDED', `Only ${String(e.extra['remaining'])} ${currency} minor units may be sent this month`, { remaining: e.extra['remaining'], currency, limitedBy: 'entitlement' });
}

const refusal = (remaining: bigint, currency: Currency, limitedBy: LimitDecision['limitedBy']): DomainError =>
  new DomainError('LIMIT_EXCEEDED', `Only ${remaining} ${currency} minor units may be sent this month`, { remaining: remaining.toString(), currency, limitedBy });

export interface LimitDecision {
  allowed: boolean;
  /** The lower of the two caps, less what this month already used. */
  remaining: Money;
  limitedBy: 'entitlement' | 'risk';
  tier: RiskTier;
  risk: { limit: Money; used: Money };
  entitlement?: { limit: Money; remaining: Money };
}

export class P2pLimitService {
  private readonly db: Database;
  private readonly memberships: MembershipService;
  private readonly entitlements: EntitlementService;
  private readonly plans: PlanService;
  constructor(
    db: Database,
    memberships: MembershipService,
    entitlements: EntitlementService,
    plans: PlanService,
  ) {
    this.db = db;
    this.memberships = memberships;
    this.entitlements = entitlements;
    this.plans = plans;
  }

  async tierOf(partyId: string, db: SqlClient = this.db): Promise<RiskTier> {
    const r = await db.query<{ tier: RiskTier }>('select tier from ops.risk_tier where party_id = $1', [partyId]);
    return r.rows[0]?.tier ?? DEFAULT_TIER;
  }

  /**
   * Staff move a member between tiers with a reason; the audit chain is the caller's job. In the product only an approved change calls it
   * (risk-tier-change.ts), with its transaction.
   */
  async setTier(partyId: string, tier: RiskTier, setBy: string, reason: string, now: Date, tx: SqlClient = this.db): Promise<void> {
    if (!reason.trim()) throw new DomainError('VALIDATION_FAILED', 'A reason is required');
    await tx.query(
      `insert into ops.risk_tier (party_id, tier, set_by, reason, updated_at) values ($1, $2, $3, $4, $5)
       on conflict (party_id) do update set tier = excluded.tier, set_by = excluded.set_by, reason = excluded.reason, updated_at = excluded.updated_at`,
      [partyId, tier, setBy, reason, now],
    );
  }

  private async riskLimitOf(db: SqlClient, tier: RiskTier, currency: Currency): Promise<bigint> {
    const r = await db.query<{ p2p_monthly_minor: string }>('select p2p_monthly_minor::text from ops.risk_limit where tier = $1 and currency = $2', [tier, currency]);
    return BigInt(r.rows[0]?.p2p_monthly_minor ?? '0');
  }

  async decide(partyId: string, amount: Money, now: Date): Promise<LimitDecision> {
    const tier = await this.tierOf(partyId);
    const riskLimit = await this.riskLimitOf(this.db, tier, amount.currency);
    const used = await this.usedThisMonth(this.db, partyId, amount.currency, now);
    const riskRemaining = riskLimit - used < 0n ? 0n : riskLimit - used;
    let remaining = riskRemaining;
    let limitedBy: LimitDecision['limitedBy'] = 'risk';
    let entitlement: LimitDecision['entitlement'];
    const m = await this.memberships.forMember(partyId);
    if (m && m.status === 'active') {
      const plan = await this.plans.get(m.planCode, m.planVersion);
      if (plan?.entitlements[P2P_ENTITLEMENT]) {
        const d = await this.entitlements.can(m, P2P_ENTITLEMENT, amount.minor, now);
        entitlement = { limit: money(d.limit, amount.currency), remaining: money(d.remaining, amount.currency) };
        if (d.remaining < remaining) {
          remaining = d.remaining;
          limitedBy = 'entitlement';
        }
      }
    }
    return {
      allowed: amount.minor <= remaining,
      remaining: money(remaining, amount.currency),
      limitedBy,
      tier,
      risk: { limit: money(riskLimit, amount.currency), used: money(used, amount.currency) },
      ...(entitlement ? { entitlement } : {}),
    };
  }

  /**
   * The monthly risk limit once more, under the sender's wallet lock (T-0544): this month's ledger sends counted in creation order up to and
   * including this one. Two sends begun in parallel both passed the first check; counted in order, the later one sees the earlier one
   * and is refused when together they exceed the limit, whichever posts first. The plan's counter is consumed in the same transaction by `recheck` (T-1431).
   * Under the member's limit lock, every live per-diem send of the month counts too, whenever it was recorded (T-1731).
   */
  async recheckRisk(tx: SqlClient, partyId: string, transfer: { id: string; createdAt: string; amount: Money }, now: Date): Promise<void> {
    await lockMemberLimit(tx, partyId);
    // Every read goes through the posting transaction's own connection (the caller holds it open).
    const { currency } = transfer.amount;
    const riskLimit = await this.riskLimitOf(tx, await this.tierOf(partyId, tx), currency);
    const r = await tx.query<{ used: string }>(usedSql(' and (created_at, id) <= ($4::timestamptz, $5::uuid)'), [partyId, currency, monthStart(now), transfer.createdAt, transfer.id]);
    const used = BigInt(r.rows[0]?.used ?? '0');
    if (used > riskLimit) {
      const before = used - transfer.amount.minor;
      throw refusal(riskLimit - before < 0n ? 0n : riskLimit - before, currency, 'risk');
    }
  }

  /**
   * The monthly limit of a per-diem send, inside the transaction that inserts it (T-1731): the limit lock, then the tier, the limit and the month's
   * use read on that transaction, then the plan's usage consumed there under `usageKey`. Refuses as the ledger does: with the lower of the two caps'
   * remaining and which one it is. `plan` comes from `planFor`, read before the transaction. A refusal must roll the transaction back.
   */
  async admitPerDiem(tx: SqlClient, partyId: string, amount: Money, plan: MembershipRef | undefined, usageKey: string, now: Date): Promise<void> {
    await lockMemberLimit(tx, partyId);
    const { currency } = amount;
    const riskLimit = await this.riskLimitOf(tx, await this.tierOf(partyId, tx), currency);
    const used = await this.usedThisMonth(tx, partyId, currency, now);
    const riskRemaining = riskLimit - used < 0n ? 0n : riskLimit - used;
    if (amount.minor > riskRemaining) {
      const planned = plan ? await this.entitlements.can(plan, P2P_ENTITLEMENT, amount.minor, now, tx) : undefined;
      if (planned && planned.remaining < riskRemaining) throw refusal(planned.remaining, currency, 'entitlement');
      throw refusal(riskRemaining, currency, 'risk');
    }
    if (!plan) return;
    try {
      await this.entitlements.consume(plan, P2P_ENTITLEMENT, amount.minor, usageKey, now, tx);
    } catch (e) {
      throw asSendRefusal(e, currency);
    }
  }

  /** Throws LIMIT_EXCEEDED with the remaining amount (REQ-PAY-002). */
  async check(partyId: string, amount: Money, now: Date): Promise<LimitDecision> {
    const d = await this.decide(partyId, amount, now);
    if (!d.allowed) throw new DomainError('LIMIT_EXCEEDED', `Only ${d.remaining.minor} ${d.remaining.currency} minor units may be sent this month`, { remaining: d.remaining.minor.toString(), currency: d.remaining.currency, limitedBy: d.limitedBy });
    return d;
  }

  /** The active membership whose plan names the P2P entitlement, else undefined. Read before the posting transaction (through `this.db`: nothing inside the guard may use it). */
  async planFor(partyId: string): Promise<MembershipRef | undefined> {
    const m = await this.memberships.forMember(partyId);
    if (!m || m.status !== 'active') return undefined;
    const plan = await this.plans.get(m.planCode, m.planVersion);
    return plan?.entitlements[P2P_ENTITLEMENT] ? m : undefined;
  }

  /**
   * The guard of the post and of the hold, under the sender's wallet lock: the monthly risk limit first (unchanged), then, when the sender has a plan
   * that names the entitlement, the plan's usage is consumed on the posting transaction (T-1431). The usage row commits with the journal or not at all.
   * A LIMIT_EXCEEDED from the counter is rethrown, never caught here or by the caller's transaction: it must roll the journal back (see `EntitlementService.consume`).
   */
  async recheck(tx: SqlClient, transfer: { id: string; createdAt: string; amount: Money; fromPartyId?: string | undefined }, plan: MembershipRef | undefined, usageKey: string, now: Date): Promise<void> {
    await this.recheckRisk(tx, transfer.fromPartyId!, transfer, now);
    if (!plan) return;
    try {
      await this.entitlements.consume(plan, P2P_ENTITLEMENT, transfer.amount.minor, usageKey, now, tx);
    } catch (e) {
      throw asSendRefusal(e, transfer.amount.currency);
    }
  }

  /** A cancelled hold hands its usage back once (`{usageKey}:return`); a send that consumed nothing is a no-op. With `tx`, on the caller's transaction. */
  giveBack(usageKey: string, tx?: SqlClient): Promise<void> {
    return this.entitlements.giveBack(usageKey, `${usageKey}:return`, tx);
  }

  private async usedThisMonth(db: SqlClient, partyId: string, currency: Currency, now: Date): Promise<bigint> {
    const r = await db.query<{ used: string }>(usedSql(), [partyId, currency, monthStart(now)]);
    return BigInt(r.rows[0]?.used ?? '0');
  }
}
