// Entitlements (T-0302): can() answers "may this member use N units of key now?" from the plan
// version's template and the usage row for the current period; consume() records usage
// idempotently so a retried checkout never double-spends a credit (REQ-ESIM-002 relies on it). consume is a single conditional upsert, so overlapping
// consumes cannot overspend; it runs in a caller's transaction when given one (T-1429).
import { DomainError } from '@zuz/domain';
import type { Database, SqlClient } from '../db.ts';
import type { EntitlementTemplate, PlanService } from './plans.ts';

export interface Decision {
  allowed: boolean;
  remaining: bigint;
  limit: bigint;
  unit: EntitlementTemplate['unit'];
  resetsAt?: string;
}

export interface MembershipRef {
  id: string;
  planCode: string;
  planVersion: number;
  status: 'incomplete' | 'active' | 'past_due' | 'paused' | 'cancelled';
  createdAt: string;
  termMonths: number;
}

/** First day of the period that contains `at`, as an ISO date. */
export function periodStart(period: EntitlementTemplate['period'], at: Date, membershipStart: Date): string {
  if (period === 'month') return `${at.getUTCFullYear()}-${String(at.getUTCMonth() + 1).padStart(2, '0')}-01`;
  if (period === 'term') return membershipStart.toISOString().slice(0, 10);
  return '1970-01-01';
}

export function periodEnd(period: EntitlementTemplate['period'], at: Date, membershipStart: Date, termMonths: number): string | undefined {
  if (period === 'month') return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1)).toISOString();
  if (period === 'term') {
    const d = new Date(membershipStart);
    d.setUTCMonth(d.getUTCMonth() + termMonths);
    return d.toISOString();
  }
  return undefined;
}

export class EntitlementService {
  private readonly db: Database;
  private readonly plans: PlanService;
  constructor(
    db: Database,
    plans: PlanService,
  ) {
    this.db = db;
    this.plans = plans;
  }

  async can(m: MembershipRef, key: string, amount: bigint, at: Date, db: SqlClient = this.db): Promise<Decision> {
    const plan = await this.plans.get(m.planCode, m.planVersion, db);
    const t = plan?.entitlements[key];
    if (!plan || !t) return { allowed: false, remaining: 0n, limit: 0n, unit: 'count' };
    if (m.status !== 'active') return { allowed: false, remaining: 0n, limit: BigInt(t.limit), unit: t.unit, ...(resets(t, at, m)) };
    const start = periodStart(t.period, at, new Date(m.createdAt));
    const used = await db.query<{ used: string }>('select used::text as used from billing.entitlement_usage where membership_id = $1 and key = $2 and period_start = $3', [m.id, key, start]);
    const limit = BigInt(t.limit);
    const remaining = limit - BigInt(used.rows[0]?.used ?? '0');
    return { allowed: amount <= remaining, remaining: remaining < 0n ? 0n : remaining, limit, unit: t.unit, ...resets(t, at, m) };
  }

  /**
   * Records usage; the same idempotency key is a no-op. Throws LIMIT_EXCEEDED when it would overspend. The counter's write is the check
   * (T-1429): the usage upsert only applies while `used + amount <= limit`, evaluated on the locked, latest committed row, so overlapping
   * consumes cannot both pass. With `db` it runs on the caller's client and opens no transaction: a throw in the caller's transaction undoes it.
   * The consumption row is written before the usage check, so a caller that passes `db` must let LIMIT_EXCEEDED roll its transaction back
   * (rethrow it): catching it and committing would leave a consumption row that a retry under the same key answers as a replay that never counted.
   */
  async consume(m: MembershipRef, key: string, amount: bigint, idempotencyKey: string, at: Date, db?: SqlClient): Promise<Decision> {
    if (amount <= 0n) throw new DomainError('VALIDATION_FAILED', 'Amount must be positive');
    if (db) return this.consumeOn(db, m, key, amount, idempotencyKey, at);
    return this.db.transaction((tx) => this.consumeOn(tx, m, key, amount, idempotencyKey, at));
  }

  private async consumeOn(c: SqlClient, m: MembershipRef, key: string, amount: bigint, idempotencyKey: string, at: Date): Promise<Decision> {
    const prior = await c.query('select 1 from billing.entitlement_consumption where idempotency_key = $1', [idempotencyKey]);
    if (prior.rowCount > 0) return this.can(m, key, 0n, at, c);
    const refuse = (remaining: bigint, unit?: string): DomainError => {
      const left = remaining < 0n ? 0n : remaining;
      return new DomainError('LIMIT_EXCEEDED', `Only ${left}${unit ? ` ${unit}` : ''} of ${key} left this period`, { remaining: left.toString(), key });
    };
    const plan = await this.plans.get(m.planCode, m.planVersion, c);
    const t = plan?.entitlements[key];
    if (!plan || !t || m.status !== 'active') throw refuse(0n);
    const limit = BigInt(t.limit);
    const start = periodStart(t.period, at, new Date(m.createdAt));
    const used = async (): Promise<bigint> => BigInt((await c.query<{ used: string }>('select used::text as used from billing.entitlement_usage where membership_id = $1 and key = $2 and period_start = $3', [m.id, key, start])).rows[0]?.used ?? '0');
    if (amount > limit) throw refuse(limit - (await used()), t.unit);
    // The consumption row first: a concurrent request under the same key that committed first answers as a replay.
    const mine = await c.query('insert into billing.entitlement_consumption (idempotency_key, membership_id, key, amount, period_start) values ($1, $2, $3, $4, $5) on conflict (idempotency_key) do nothing returning 1', [idempotencyKey, m.id, key, amount.toString(), start]);
    if (mine.rowCount === 0) return this.can(m, key, 0n, at, c);
    const next = await c.query<{ used: string }>(
      `insert into billing.entitlement_usage (membership_id, key, period_start, used, updated_at) values ($1, $2, $3, $4, $5)
       on conflict (membership_id, key, period_start) do update set used = billing.entitlement_usage.used + excluded.used, updated_at = excluded.updated_at
       where billing.entitlement_usage.used + excluded.used <= $6 returning used::text as used`,
      [m.id, key, start, amount.toString(), at, limit.toString()],
    );
    if (next.rowCount === 0) throw refuse(limit - (await used()), t.unit);
    return { allowed: true, remaining: limit - BigInt(next.rows[0]!.used), limit, unit: t.unit, ...resets(t, at, m) };
  }

  /** Hands one consumption back, once: a negative row under `returnKey`, and only when that row was inserted, `used` goes down (never below 0). A key never consumed, or a return row's own key, is a no-op. Idempotent per `returnKey`: a caller names one fixed return key per event that hands it back. */
  async giveBack(consumedKey: string, returnKey: string, db?: SqlClient): Promise<void> {
    const run = async (c: SqlClient): Promise<void> => {
      const row = await c.query<{ membership_id: string; key: string; amount: string; period_start: string }>('select membership_id, key, amount::text as amount, period_start::text as period_start from billing.entitlement_consumption where idempotency_key = $1', [consumedKey]);
      const r = row.rows[0];
      if (!r || BigInt(r.amount) <= 0n) return;
      const ins = await c.query('insert into billing.entitlement_consumption (idempotency_key, membership_id, key, amount, period_start) values ($1, $2, $3, $4, $5) on conflict (idempotency_key) do nothing returning 1', [returnKey, r.membership_id, r.key, (-BigInt(r.amount)).toString(), r.period_start]);
      if (ins.rowCount === 0) return;
      await c.query('update billing.entitlement_usage set used = greatest(used - $4, 0), updated_at = now() where membership_id = $1 and key = $2 and period_start = $3', [r.membership_id, r.key, r.period_start, r.amount]);
    };
    if (db) return run(db);
    return this.db.transaction(run);
  }

  /**
   * Counts a consumption that was handed back (T-2261), once per `againKey`: `amount`, by default what was consumed, in the period it was
   * first counted in. Only when a row is under one of `returnKeys`, so what was never handed back is not counted twice. It never refuses, on
   * limit or membership status: it records money that has already moved. It runs on the caller's transaction.
   */
  async countAgain(consumedKey: string, returnKeys: readonly string[], againKey: string, db: SqlClient, amount?: bigint): Promise<void> {
    const row = await db.query<{ membership_id: string; key: string; amount: string; period_start: string }>(
      `select membership_id, key, amount::text as amount, period_start::text as period_start from billing.entitlement_consumption
        where idempotency_key = $1 and exists (select 1 from billing.entitlement_consumption where idempotency_key = any($2::text[]))`,
      [consumedKey, returnKeys],
    );
    const r = row.rows[0];
    if (!r) return;
    const counted = (amount ?? BigInt(r.amount)).toString();
    const ins = await db.query('insert into billing.entitlement_consumption (idempotency_key, membership_id, key, amount, period_start) values ($1, $2, $3, $4, $5) on conflict (idempotency_key) do nothing returning 1', [againKey, r.membership_id, r.key, counted, r.period_start]);
    if (ins.rowCount === 0) return;
    await db.query('update billing.entitlement_usage set used = used + $4, updated_at = now() where membership_id = $1 and key = $2 and period_start = $3', [r.membership_id, r.key, r.period_start, counted]);
  }

  /** Every entitlement of the plan with what is left, for /me/capabilities. */
  async summary(m: MembershipRef, at: Date): Promise<Record<string, { remaining: string; unit: string; resetsAt?: string }>> {
    const plan = await this.plans.get(m.planCode, m.planVersion);
    const out: Record<string, { remaining: string; unit: string; resetsAt?: string }> = {};
    for (const key of Object.keys(plan?.entitlements ?? {})) {
      const d = await this.can(m, key, 0n, at);
      out[key] = { remaining: d.remaining.toString(), unit: d.unit, ...(d.resetsAt ? { resetsAt: d.resetsAt } : {}) };
    }
    return out;
  }
}

const resets = (t: EntitlementTemplate, at: Date, m: MembershipRef): { resetsAt?: string } => {
  const end = periodEnd(t.period, at, new Date(m.createdAt), m.termMonths);
  return end ? { resetsAt: end } : {};
};
