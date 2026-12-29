// Memberships (T-0302): createMembership starts a subscription at the BillingPort (vendor ref in
// ops.external_ref) and pins the plan version. Status mirrors the vendor via webhooks (T-0303).
// T-2025: the request is on record as `incomplete` before the vendor is asked, and is finished (`active`, linked) by its caller or by the
// worker's sweep, always with the parameters on the row. A refused one is kept as `cancelled` with no `cancelled_at`: it never was a
// membership. Neither reads as a membership (`A_MEMBERSHIP`).
// T-2162: a request whose key the vendor no longer keeps has a case; finance's resolution reads the vendor and links or ends it.
// T-0310 (REQ-BIL-004): the funder lists the memberships they pay for and cancels one at the end of the paid period;
// until then it stays active and reads as ending on `cancelAt`, and the member keeps every unit of money loaded.
import { createHash } from 'node:crypto';
import { DomainError, isUuidShape, uuidv7, type Currency, type Money } from '@zuz/domain';
import { BillingError, type BillingPort, type SubscriptionsByKey } from '@zuz/ports';
import { isPgError, PG, type Database, type SqlClient } from '../db.ts';
import { openCase } from '../ops/cases.ts';
import { linkRef, refOf } from '../ops/external-ref.ts';
import { findByClaim, putMarker } from '../ops/workflow-marker.ts';
import type { MembershipRef } from './entitlements.ts';
import type { PlanService } from './plans.ts';

export interface Membership extends MembershipRef {
  memberPartyId: string;
  funderPartyId: string;
  price: Money;
  currentPeriodEnd?: string;
  /** Set once the funder cancelled: the membership ends on this date, the end of the paid period. */
  cancelAt?: string;
  dunningAttempts: number;
}

interface Row {
  id: string;
  member_party_id: string;
  funder_party_id: string;
  plan_code: string;
  plan_version: number;
  status: Membership['status'];
  term_months: number;
  price_minor: string;
  currency: Currency;
  current_period_end: string | Date | null;
  cancel_at: string | Date | null;
  dunning_attempts: number;
  created_at: string | Date;
  idempotency_key: string;
  cancelled_at: string | Date | null;
}

/** `ops.workflow_marker` kind of a key whose subscription a lost race ended (T-0770); the claim is the key. */
const LOST_KEY_KIND = 'membership_lost_key';
/** The ops case of a subscription that is, or may be (T-2025: a request never confirmed), at the billing provider with no membership here. */
export const ORPHAN_SUBSCRIPTION_CASE = 'membership_orphan_subscription';

/** The reason on the case of a request that got no answer in its time (T-2025). */
export const UNCONFIRMED_REASON = 'REQUEST_UNCONFIRMED';
/** What the resolution of such a case did at the membership; `finished` when the request was no longer open (T-2162). */
export type UnconfirmedOutcome = 'linked' | 'ended' | 'finished';

/** The rows of billing.membership that are memberships: not a request still unfinished, nor one the provider refused (T-2025). */
export const A_MEMBERSHIP = `status <> 'incomplete' and (status <> 'cancelled' or cancelled_at is not null)`;

/** A request younger than this is left to its caller. */
const SWEEP_AFTER_MS = 2 * 60_000;
/** The provider keeps a key for 24 hours; from this age on nothing is sent under it again. */
const KEY_KEPT_MS = 23 * 3_600_000;
const SWEEP_BATCH = 100;
/** The longest one request to the billing provider takes (the adapter's time limit). */
const CALL_LIMIT_MS = 15_000;
/**
 * T-2162: finance settles a request only from this age. A sweep judges its whole batch by the time it started and sends the requests
 * in turn, so the last may go out a batch of slow calls after the key's time; 5 minutes more for that call and for clocks apart.
 */
const SETTLE_FROM_MS = KEY_KEPT_MS + SWEEP_BATCH * CALL_LIMIT_MS + 5 * 60_000;
/** Failures that say the provider made nothing. */
const REFUSALS: ReadonlySet<BillingError['code']> = new Set(['CARD_DECLINED', 'UNKNOWN_CUSTOMER', 'UNKNOWN_PLAN', 'INVALID_REQUEST']);
const REFUSED = 'The billing provider refused that request; use a new Idempotency-Key';
/** The dedupe key of an unconfirmed request's case is this and the membership's id. */
const UNFINISHED_CASE_KEY = 'membership-unfinished:';
const isRefused = (r: Row): boolean => r.status === 'cancelled' && r.cancelled_at === null;

export class MembershipService {
  private readonly db: Database;
  private readonly plans: PlanService;
  private readonly billing: BillingPort;
  constructor(
    db: Database,
    plans: PlanService,
    billing: BillingPort,
  ) {
    this.db = db;
    this.plans = plans;
    this.billing = billing;
  }

  /** `planVersion` pins a version chosen earlier (a funder's invite, T-0307); otherwise the one offered now. */
  async create(input: { idempotencyKey: string; memberPartyId: string; funderPartyId: string; funderEmail: string; planCode: string; planVersion?: number; termMonths?: number; onRecord?: (tx: SqlClient) => Promise<void> }, now: Date): Promise<Membership> {
    const existing = await this.rowByKey(input.idempotencyKey);
    if (existing) return this.repeat(existing, input, now);
    // A key whose subscription was ended because the member was taken is never sent to the vendor again: the vendor would replay the ended one.
    if (await this.isLostKey(input.idempotencyKey)) {
      throw new DomainError('IDEMPOTENCY_CONFLICT', 'That request was refused because the member already had a membership; use a new Idempotency-Key');
    }
    // Before any vendor call, so the common conflict never reaches it (the index below settles the true race). The same key recorded a
    // moment ago is this request, not another.
    if ((await this.db.query(`select 1 from billing.membership where member_party_id = $1 and status <> 'cancelled' and idempotency_key <> $2 limit 1`, [input.memberPartyId, input.idempotencyKey])).rows[0]) {
      throw new DomainError('IDEMPOTENCY_CONFLICT', 'That member already has a membership');
    }
    const pinned = input.planVersion === undefined ? undefined : await this.plans.get(input.planCode, input.planVersion);
    if (input.planVersion !== undefined && !pinned) throw new DomainError('NOT_FOUND', `No plan version ${input.planCode} v${input.planVersion}`);
    const plan = pinned ?? (await this.plans.current(input.planCode, now));
    const termMonths = input.termMonths ?? plan.termMonths;
    await this.ensureCustomer(input.funderPartyId, input.funderEmail);

    // On record before the subscription is asked for: the row holds the member, and everything the vendor is sent. What the caller
    // needs to still be true (`onRecord`) is checked in the same transaction.
    try {
      await this.db.transaction(async (tx) => {
        await input.onRecord?.(tx);
        await tx.query(
          `insert into billing.membership (id, idempotency_key, member_party_id, funder_party_id, plan_code, plan_version, status, term_months, price_minor, currency, created_at, updated_at)
           values ($1, $2, $3, $4, $5, $6, 'incomplete', $7, $8, $9, $10, $10)`,
          [uuidv7(now), input.idempotencyKey, input.memberPartyId, input.funderPartyId, plan.planCode, plan.version, termMonths, plan.price.minor.toString(), plan.price.currency, now],
        );
      });
    } catch (e) {
      if (!(e instanceof DomainError) && !isPgError(e, PG.UNIQUE_VIOLATION)) throw e;
      // The same key recorded in the meantime, else the member taken by another request, or what `onRecord` refused.
      const raced = await this.rowByKey(input.idempotencyKey);
      if (raced) return this.repeat(raced, input, now);
      if (e instanceof DomainError) throw e;
      throw new DomainError('IDEMPOTENCY_CONFLICT', 'That member already has a membership');
    }
    return this.finish((await this.rowByKey(input.idempotencyKey))!, now, true);
  }

  /** A key already on record: its funder's and its member's only. An unfinished request is finished, a finished one answers as before. */
  private async repeat(row: Row, of: { funderPartyId: string; memberPartyId: string }, now: Date): Promise<Membership> {
    // Another caller reusing a key is a conflict, never the first caller's membership handed back.
    if (row.funder_party_id !== of.funderPartyId || row.member_party_id !== of.memberPartyId) throw new DomainError('IDEMPOTENCY_CONFLICT', 'That idempotency key was used for another request');
    if (row.status === 'incomplete') return this.finish(row, now);
    if (isRefused(row)) throw new DomainError('IDEMPOTENCY_CONFLICT', REFUSED);
    return toMembership(row);
  }

  /**
   * Asks the vendor for the recorded request's subscription, under its key and with only what the row holds, then makes the row
   * `active` and links the subscription in one transaction. A refusal frees the member; any other failure leaves the request open.
   * `first` is the call made right after the request was recorded: only then has nothing been sent under the key before.
   */
  private async finish(row: Row, now: Date, first = false): Promise<Membership> {
    const startedAt = new Date(row.created_at);
    if (now.getTime() - startedAt.getTime() >= KEY_KEPT_MS) {
      await this.openUnfinishedCase(row, now);
      throw new DomainError('IDEMPOTENCY_CONFLICT', 'This request can no longer be completed; our team will look into it');
    }
    const customerId = await this.customerOf(row.funder_party_id);
    if (!customerId) throw new Error('A recorded membership request has no billing customer');
    let subscriptionId: string;
    try {
      const price: Money = { minor: BigInt(row.price_minor), currency: row.currency };
      subscriptionId = (await this.billing.createSubscription({ customerId, planCode: row.plan_code, price, termMonths: row.term_months, startedAt: startedAt.toISOString() }, row.idempotency_key)).subscriptionId;
    } catch (e) {
      if (!(e instanceof BillingError)) throw e;
      // UNKNOWN_PLAN is the adapter's own answer, given without asking the vendor: it says nothing about an earlier call under the key.
      if (!REFUSALS.has(e.code) || (e.code === 'UNKNOWN_PLAN' && !first)) throw new DomainError('PROVIDER_UNAVAILABLE', 'Billing did not confirm the request; send it again with the same Idempotency-Key');
      await this.end(this.db, row.id, now);
      throw mapBillingError(e);
    }

    await this.db.transaction((tx) => this.link(tx, row, subscriptionId, now));
    const done = (await this.rowByKey(row.idempotency_key))!;
    // Another call under this key was refused meanwhile: there is no membership for the subscription this one was answered.
    if (isRefused(done)) {
      await this.endLostSubscription(row.idempotency_key, row.member_party_id, subscriptionId, now);
      throw new DomainError('IDEMPOTENCY_CONFLICT', REFUSED);
    }
    return toMembership(done);
  }

  /** Ends an open request as a refused one ends: it never was a membership, and the member is free. False when it was no longer open. */
  private async end(client: SqlClient, id: string, now: Date): Promise<boolean> {
    return !!(await client.query(`update billing.membership set status = 'cancelled', updated_at = $2 where id = $1 and status = 'incomplete'`, [id, now])).rowCount;
  }

  /** Makes an open request `active` with its subscription, in the caller's transaction. False when it was no longer open. */
  private async link(tx: SqlClient, row: Row, subscriptionId: string, now: Date): Promise<boolean> {
    // A request made by accepting a funder's invite (T-0307) leaves it accepted, whoever finishes it.
    const named = /^funder-invite:([^:]+)/.exec(row.idempotency_key)?.[1];
    const inviteId = named && isUuidShape(named) ? named : undefined;
    // The invite before the membership, the order an acceptance takes them in (its hold, then its insert), so neither waits on the other.
    if (inviteId) await tx.query('select 1 from billing.funder_invite where id = $1 and funder_party_id = $2 for update', [inviteId, row.funder_party_id]);
    const made = await tx.query(`update billing.membership set status = 'active', updated_at = $2 where id = $1 and status = 'incomplete'`, [row.id, now]);
    if (!made.rowCount) return false;
    await tx.query(`insert into ops.external_ref (entity_type, entity_id, provider, external_id) values ('membership', $1, 'stripe', $2)`, [row.id, subscriptionId]);
    if (inviteId) await tx.query(`update billing.funder_invite set status = 'accepted', member_party_id = $3, membership_id = $4, decided_at = $5 where id = $1 and funder_party_id = $2 and status = 'open'`, [inviteId, row.funder_party_id, row.member_party_id, row.id, now]);
    return true;
  }

  /**
   * T-2162: the resolution of a request that got no answer in its time. The provider is read here, outside any transaction, and the
   * answered step settles the request inside the caller's: with no subscription under its key it ends, with one it is linked and
   * active. A customer the provider does not know has none (T-2259). A subscription that has ended there is not counted. Too early
   * a resolution, no answer, more than one, or a live one with no key that no membership holds, throws and settles nothing. A call
   * that is answered after the request ended finds it ended, and ends its own subscription (`finish`).
   */
  async settlerFor(membershipId: string, now: Date): Promise<(tx: SqlClient, now: Date) => Promise<UnconfirmedOutcome>> {
    const row = isUuidShape(membershipId) ? (await this.db.query<Row>(`select * from billing.membership where id = $1 and status = 'incomplete'`, [membershipId])).rows[0] : undefined;
    if (!row) return async () => 'finished';
    if (now.getTime() - new Date(row.created_at).getTime() < SETTLE_FROM_MS) {
      throw new DomainError('IDEMPOTENCY_CONFLICT', 'A call to the billing provider for this request may still be on its way; resolve it a little later', { reason: 'request_settling' });
    }
    const customerId = await this.customerOf(row.funder_party_id);
    if (!customerId) throw new Error('A recorded membership request has no billing customer');
    let found: SubscriptionsByKey;
    try {
      found = await this.billing.subscriptionsByKey(customerId, row.idempotency_key);
    } catch (e) {
      if (!(e instanceof BillingError)) throw e;
      if (e.code !== 'UNKNOWN_CUSTOMER') throw new DomainError('PROVIDER_UNAVAILABLE', 'The billing provider could not be read, so the case stays open');
      found = { keyed: [], unkeyed: [] };
    }
    // A live one with no key, held by no membership, may be this request's: the member is not freed beside it.
    const unaccounted = await this.db.query(
      `select 1 from unnest($1::text[]) u(id) where not exists (select 1 from ops.external_ref x where x.entity_type = 'membership' and x.provider = 'stripe' and x.external_id = u.id) limit 1`,
      [found.unkeyed],
    );
    if (unaccounted.rows.length) throw new DomainError('IDEMPOTENCY_CONFLICT', 'The billing provider holds a subscription of this customer that no membership accounts for, so the case stays open', { reason: 'unaccounted_subscription' });
    const [live, ...more] = found.keyed.filter((s) => s.status !== 'cancelled');
    if (more.length) throw new DomainError('IDEMPOTENCY_CONFLICT', 'The billing provider holds more than one subscription for this request, so the case stays open', { reason: 'more_than_one_subscription' });
    return async (tx, now) => {
      if (live) return (await this.link(tx, row, live.subscriptionId, now)) ? 'linked' : 'finished';
      return (await this.end(tx, row.id, now)) ? 'ended' : 'finished';
    };
  }

  /**
   * The worker's sweep: finishes each request older than 2 minutes whose key the vendor still keeps, and opens one case for each one it
   * no longer does. One request's failure leaves the others to run.
   */
  async finishUnfinished(now: Date): Promise<{ finished: number; failed: number; cased: number }> {
    const report = { finished: 0, failed: 0, cased: 0 };
    const kept = new Date(now.getTime() - KEY_KEPT_MS);
    const due = await this.db.query<Row>(`select * from billing.membership where status = 'incomplete' and created_at < $1 and created_at > $2 order by created_at limit ${SWEEP_BATCH}`, [new Date(now.getTime() - SWEEP_AFTER_MS), kept]);
    for (const row of due.rows) {
      try {
        await this.finish(row, now);
        report.finished += 1;
      } catch {
        report.failed += 1;
      }
    }
    const old = await this.db.query<Row>(
      `select * from billing.membership m where status = 'incomplete' and created_at <= $1
          and not exists (select 1 from ops.case c where c.dedupe_key = $2 || m.id::text) order by created_at limit ${SWEEP_BATCH}`,
      [kept, UNFINISHED_CASE_KEY],
    );
    for (const row of old.rows) if (await this.openUnfinishedCase(row, now)) report.cased += 1;
    return report;
  }

  private openUnfinishedCase(row: Row, now: Date): Promise<boolean> {
    return openCase(this.db, { kind: ORPHAN_SUBSCRIPTION_CASE, dedupeKey: `${UNFINISHED_CASE_KEY}${row.id}`, severity: 'high', payload: { membershipId: row.id, memberPartyId: row.member_party_id, funderPartyId: row.funder_party_id, reason: UNCONFIRMED_REASON }, now });
  }

  /** Whether a request under this name (the key, or its next tries) is still unfinished. */
  async hasUnfinished(name: string, client: SqlClient = this.db): Promise<boolean> {
    return (await client.query(`select 1 from billing.membership where (idempotency_key = $1 or idempotency_key like $1 || ':%') and status = 'incomplete' limit 1`, [name])).rows.length > 0;
  }

  /** The key of the next try of a request that has one name (a funder's invite): the name, then `name:2`, `name:3` after each refusal. */
  async keyFor(name: string): Promise<string> {
    const r = await this.db.query<{ n: number }>(`select count(*)::int as n from billing.membership where (idempotency_key = $1 or idempotency_key like $1 || ':%') and status = 'cancelled' and cancelled_at is null`, [name]);
    const refused = r.rows[0]!.n;
    return refused ? `${name}:${refused + 1}` : name;
  }

  /**
   * A caller starting a membership by hand (POST /memberships, T-0312): for themselves, or for a member who accepted their invite (T-0307);
   * for no one else (403). The plan must be on offer and the term one the contract allows (422) before the vendor hears of it, and a member
   * who already holds a membership is not displaced by it (409).
   */
  async createForCaller(input: { idempotencyKey: string; callerPartyId: string; memberPartyId: string; funderEmail: string; planCode: string; termMonths?: number }, now: Date): Promise<Membership> {
    const existing = await this.rowByKey(input.idempotencyKey);
    if (existing) return this.repeat(existing, { funderPartyId: input.callerPartyId, memberPartyId: input.memberPartyId }, now);
    if (input.memberPartyId !== input.callerPartyId) {
      const invited = await this.db.query(`select 1 from billing.funder_invite where funder_party_id = $1 and member_party_id = $2 and status = 'accepted' limit 1`, [input.callerPartyId, input.memberPartyId]);
      if (!invited.rows[0]) throw new DomainError('FORBIDDEN', 'You can start a membership for yourself or for a member who accepted your invite');
    }
    if (input.termMonths !== undefined && (!Number.isInteger(input.termMonths) || input.termMonths < 1 || input.termMonths > 12)) throw new DomainError('VALIDATION_FAILED', 'termMonths must be a whole number from 1 to 12');
    try {
      await this.plans.current(input.planCode, now);
    } catch (e) {
      if (e instanceof DomainError && e.code === 'NOT_FOUND') throw new DomainError('VALIDATION_FAILED', `${input.planCode} is not a plan on offer`);
      throw e;
    }
    return this.create({ idempotencyKey: input.idempotencyKey, memberPartyId: input.memberPartyId, funderPartyId: input.callerPartyId, funderEmail: input.funderEmail, planCode: input.planCode, ...(input.termMonths !== undefined ? { termMonths: input.termMonths } : {}) }, now);
  }

  /**
   * Whether this key's subscription was ended by a lost race. T-0770: the marker lives in ops.workflow_marker (claim = the key); rows written
   * before it, in ops.external_ref (`membership_lost_key`, provider `stripe`), are still honoured, so a retry of such a key never reaches the vendor.
   */
  private async isLostKey(key: string): Promise<boolean> {
    if ((await findByClaim(this.db, LOST_KEY_KIND, key)) !== undefined) return true;
    return (await this.db.query(`select 1 from ops.external_ref where entity_type = 'membership_lost_key' and external_id = $1`, [key])).rows[0] !== undefined;
  }

  /**
   * The subscription a lost race made is ended at once. The key is remembered (so a retry is refused rather than replaying the ended
   * subscription) and, if the vendor could not be told, a case is opened: that subscription would keep billing with no membership.
   */
  private async endLostSubscription(key: string, memberPartyId: string, subscriptionId: string, now: Date): Promise<void> {
    // The key is the claim: a key is remembered once (first writer wins), whichever subject (a throwaway id) took it.
    await putMarker(this.db, { kind: LOST_KEY_KIND, subjectId: uuidv7(now), value: 'lost', claim: key });
    try {
      await this.billing.cancel(subscriptionId, 'now', `lost:${createHash('sha256').update(key).digest('hex').slice(0, 40)}`);
    } catch (e) {
      // The code only, never the text: a provider's message may name a person.
      const code = (e as { code?: unknown } | null | undefined)?.code;
      const reason = typeof code === 'string' && /^[A-Z0-9_]{1,63}$/.test(code) ? code : 'UNKNOWN';
      await openCase(this.db, { kind: ORPHAN_SUBSCRIPTION_CASE, dedupeKey: `membership-orphan:${subscriptionId}`, severity: 'high', payload: { memberPartyId, subscriptionId, reason }, now });
    }
  }

  async get(id: string): Promise<Membership | undefined> {
    const r = await this.db.query<Row>(`select * from billing.membership where id = $1 and ${A_MEMBERSHIP}`, [id]);
    return r.rows[0] ? toMembership(r.rows[0]) : undefined;
  }

  /** The request recorded under this key, whatever became of it. */
  async byKey(key: string): Promise<Membership | undefined> {
    const row = await this.rowByKey(key);
    return row ? toMembership(row) : undefined;
  }

  private async rowByKey(key: string): Promise<Row | undefined> {
    return (await this.db.query<Row>('select * from billing.membership where idempotency_key = $1', [key])).rows[0];
  }

  /** The member's current membership (one active-ish membership per member). */
  async forMember(memberPartyId: string): Promise<Membership | undefined> {
    const r = await this.db.query<Row>(`select * from billing.membership where member_party_id = $1 and ${A_MEMBERSHIP} order by (status = 'active') desc, created_at desc limit 1`, [memberPartyId]);
    return r.rows[0] ? toMembership(r.rows[0]) : undefined;
  }

  async bySubscriptionRef(subscriptionId: string): Promise<Membership | undefined> {
    const r = await this.db.query<Row>(`select m.* from billing.membership m join ops.external_ref x on x.entity_type = 'membership' and x.entity_id = m.id where x.provider = 'stripe' and x.external_id = $1`, [subscriptionId]);
    return r.rows[0] ? toMembership(r.rows[0]) : undefined;
  }

  /** `client` lets a caller put the change in its own transaction (T-0795: dunning writes its dedupe marker in the same one). */
  async setStatus(id: string, status: Membership['status'], now: Date, extra: { dunningAttempts?: number; currentPeriodEnd?: string } = {}, client: SqlClient = this.db): Promise<void> {
    await client.query(
      `update billing.membership set status = $2, updated_at = $3, dunning_attempts = coalesce($4, dunning_attempts), current_period_end = coalesce($5, current_period_end),
              paused_at = case when $2 = 'paused' then $3 else paused_at end, cancelled_at = case when $2 = 'cancelled' then $3 else cancelled_at end where id = $1`,
      [id, status, now, extra.dunningAttempts ?? null, extra.currentPeriodEnd ?? null],
    );
  }

  /** The memberships the party pays for and the one they hold, newest first; none still being set up, none refused. */
  async forParty(partyId: string): Promise<(Membership & { role: 'funder' | 'member' })[]> {
    const r = await this.db.query<Row>(`select * from billing.membership where (funder_party_id = $1 or member_party_id = $1) and ${A_MEMBERSHIP} order by created_at desc, id desc limit 50`, [partyId]);
    return r.rows.map((x) => ({ ...toMembership(x), role: x.funder_party_id === partyId ? ('funder' as const) : ('member' as const) }));
  }

  /**
   * The funder cancels at the end of the paid period, once: the vendor is told with the caller's key, so a retry is the
   * same cancel. The member cannot cancel what someone else pays for (403); anyone else's membership answers 404.
   */
  async cancel(id: string, callerPartyId: string, idempotencyKey: string): Promise<Membership> {
    const m = /^[0-9a-f-]{36}$/i.test(id) ? await this.get(id) : undefined;
    if (!m || (m.funderPartyId !== callerPartyId && m.memberPartyId !== callerPartyId)) throw new DomainError('NOT_FOUND', 'Membership not found');
    if (m.funderPartyId !== callerPartyId) throw new DomainError('FORBIDDEN', 'Only the person who pays for a membership can cancel it');
    if (m.status === 'cancelled') throw new DomainError('IDEMPOTENCY_CONFLICT', 'This membership is already cancelled');
    if (m.cancelAt) return m;
    const subscriptionId = await refOf(this.db, 'membership', id, 'stripe');
    if (!subscriptionId) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This membership has no subscription to cancel');
    let cancelAt: string | undefined;
    try {
      cancelAt = (await this.billing.cancel(subscriptionId, 'period_end', idempotencyKey)).cancelAt;
    } catch (e) {
      throw mapBillingError(e);
    }
    await this.db.query('update billing.membership set cancel_at = $2, updated_at = now() where id = $1 and cancel_at is null', [id, cancelAt ?? null]);
    return (await this.get(id))!;
  }

  /** The payer's customer at the billing vendor, made once (keyed by the party); the vendor holds their cards. */
  async ensureCustomer(partyId: string, email: string): Promise<string> {
    const known = await this.customerOf(partyId);
    if (known) return known;
    let customerId: string;
    try {
      customerId = (await this.billing.createCustomer({ partyId, email }, `cus:${partyId}`)).customerId;
    } catch (e) {
      throw mapBillingError(e);
    }
    await linkRef(this.db, { entityType: 'party', entityId: partyId, provider: 'stripe', externalId: customerId });
    return customerId;
  }

  /** The payer's billing customer, when they have saved a card or paid before. */
  customerOf(partyId: string): Promise<string | undefined> {
    return refOf(this.db, 'party', partyId, 'stripe');
  }
}

function mapBillingError(e: unknown): Error {
  if (e instanceof BillingError) {
    if (e.code === 'CARD_DECLINED') return new DomainError('VALIDATION_FAILED', 'The card was declined; try another payment method');
    if (e.code === 'PROVIDER_UNAVAILABLE') return new DomainError('PROVIDER_UNAVAILABLE', 'Billing is temporarily unavailable');
    if (e.code === 'UNKNOWN_PLAN') return new DomainError('NOT_FOUND', 'Plan not found');
    if (e.code === 'UNKNOWN_CUSTOMER') return new DomainError('VALIDATION_FAILED', 'The saved payment method is not known; save one again');
    if (e.code === 'INVALID_REQUEST') return new DomainError('VALIDATION_FAILED', 'Billing refused the request');
    if (e.code === 'INVALID_STATE') return new DomainError('IDEMPOTENCY_CONFLICT', 'The billing provider already ended this subscription');
  }
  return e as Error;
}

function toMembership(r: Row): Membership {
  return {
    id: r.id,
    memberPartyId: r.member_party_id,
    funderPartyId: r.funder_party_id,
    planCode: r.plan_code,
    planVersion: r.plan_version,
    status: r.status,
    termMonths: r.term_months,
    price: { minor: BigInt(r.price_minor), currency: r.currency },
    ...(r.current_period_end ? { currentPeriodEnd: new Date(r.current_period_end).toISOString() } : {}),
    ...(r.cancel_at ? { cancelAt: new Date(r.cancel_at).toISOString() } : {}),
    dunningAttempts: r.dunning_attempts,
    createdAt: new Date(r.created_at).toISOString(),
  };
}
