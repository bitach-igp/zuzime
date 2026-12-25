// T-2173 (TST-MKT-001, TST-ESIM-002, TST-ADM-005; REQ-MKT-001, REQ-ESIM-001, REQ-ADM-005): settling an eSIM order whose purchase outcome is unknown,
// on real Postgres, where two requests overlap. Two approvals at once, and an approval against the provider's late answer, give the order one end.
// The first request is parked holding the order's row until the second is seen waiting for it (bounded, never slept for); then both run on. The
// services under test are `club_app`. The late answer is the fulfilment job's own step: `fulfilling` to `fulfilled` with the vendor's order id linked.
// Runs only when TEST_PG_URL (owner: seeds, the wait, the reads) and TEST_PG_URL_APP (`club_app`) both name a migrated Postgres 16. Every member,
// staff account, plan, item and key is random per run.
import { randomBytes, randomInt } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, Secret, uuidv7 } from '@zuz/domain';
import { BillingSimulator } from '@zuz/ports';
import { CreditService } from '../addons/credit.ts';
import { ADDON_FULFILMENT_UNKNOWN_CASE, AddonOrderService } from '../addons/orders.ts';
import { ApprovalService } from '../approvals/service.ts';
import { roleStanding } from '../approvals/standing.ts';
import { AuditService } from '../audit/service.ts';
import { EntitlementService } from '../billing/entitlements.ts';
import { MembershipService } from '../billing/memberships.ts';
import { PlanService } from '../billing/plans.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import type { Database, QueryResult, SqlClient } from '../db.ts';
import { AccountService } from '../ledger/accounts.ts';
import { PostgresLedger } from '../ledger/post.ts';
import { openCase } from '../ops/cases.ts';
import { linkRef } from '../ops/external-ref.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';
import { AddonResolutions, type ResolutionActor } from './addon-resolution.ts';

const ownerUrl = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = ownerUrl && appUrl ? describe : describe.skip;
const NOW = new Date();
const TAG = randomBytes(6).toString('hex');
const SKU = `esim:t2173-${TAG}:IL-10GB-30D`;
const PLAN = `t2173-res-${TAG}`;
const LPA = 'LPA:1$smdp.example$MATCH-9Q7X';
/** The row lock of the resolution, and the one of the order's own step. */
const RESOLUTION_LOCK = 'from addons.addon_order where id = $1 and market = $2 for update';
const STEP_LOCK = 'from addons.addon_order where id = $1 for update';
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
const iccid = (): string => `89972${String(randomInt(10 ** 7)).padStart(7, '0')}${String(randomInt(10 ** 7)).padStart(7, '0')}`;

run('settling an eSIM order on real Postgres', { timeout: 60_000 }, () => {
  let owner: PgDatabase;
  let appDb: PgDatabase;
  let memberships: MembershipService;
  let finA: ResolutionActor;
  let finB: ResolutionActor;
  let finC: ResolutionActor;

  const orderService = (db: Database): AddonOrderService => {
    const ledger = new PostgresLedger(db);
    return new AddonOrderService(db, ledger, new AccountService(db, ledger), new CreditService(new EntitlementService(db, new PlanService(db))), { isOn: async () => true });
  };
  const resolutions = (db: Database): AddonResolutions =>
    new AddonResolutions({ db, approvals: new ApprovalService(db, roleStanding), audit: new AuditService(db), orders: orderService(db), pii, market: 'IL' });

  async function finance(): Promise<ResolutionActor> {
    const id = uuidv7();
    await owner.query(`insert into identity.staff_account (id, display_name, email_sealed, email_index, status, created_via, created_at, status_changed_at) values ($1, 'T-2173', $2, $2, 'active', 'invite', $3, $3)`, [id, Buffer.from(id), NOW]);
    await owner.query(`insert into identity.staff_role (id, staff_id, role, granted_at) values ($1, $2, 'finance', $3)`, [uuidv7(), id, NOW]);
    return { partyId: id, role: 'finance', subject: id };
  }

  beforeAll(async () => {
    owner = createPgDatabase(ownerUrl!, { max: 4 });
    appDb = createPgDatabase(appUrl!, { max: 8, statementTimeoutMs: 20_000 });
    expect((await appDb.query<{ u: string }>('select current_user as u')).rows[0]!.u).toBe('club_app');
    const sim = new BillingSimulator();
    freshSimulatorIds([sim]); // the database outlives the run: a second run must not meet the first run's vendor ids
    const plans = new PlanService(owner);
    memberships = new MembershipService(owner, plans, sim);
    await plans.ensurePlan(PLAN, PLAN);
    await plans.createVersion({ planCode: PLAN, price: money(4_900n, 'USD'), termMonths: 10, entitlements: { 'esim.dataGb': { limit: '5', unit: 'gb', period: 'month' } }, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
    await owner.query(`insert into addons.catalogue_item (sku, kind, provider, vendor_sku, title, attributes, cost_minor, price_minor, currency, synced_at) values ($1, 'esim', $2, 'IL-10GB-30D', 'Israel 10 GB', '{"dataGb": 10}', 3200, 3999, 'USD', now())`, [SKU, `t2173-${TAG}`]);
    [finA, finB, finC] = [await finance(), await finance(), await finance()];
  }, 60_000);
  afterAll(async () => {
    await owner.close();
    await appDb.close();
  });

  /** The pool as one request sees it: every transaction carries its name; `after` sees each statement it has run. */
  const side = (name: string, after: (sql: string) => Promise<void> = async () => undefined): Database => {
    const transaction = <T,>(fn: (tx: SqlClient) => Promise<T>): Promise<T> =>
      appDb.transaction(async (raw) => {
        await raw.query(`set local lock_timeout = '15s'`);
        await tagTransaction(raw, name);
        return fn({
          query: async <R,>(t: string, p?: readonly unknown[]): Promise<QueryResult<R>> => {
            const r = await raw.query<R>(t, p);
            await after(t);
            return r;
          },
        });
      });
    return { transaction, query: (t, p) => transaction((tx) => tx.query(t, p)) };
  };

  /** A paid order with no known outcome (`fulfilling`, its case open, $20.00 paid after the 5 GB credit), and finance's proposal for it. */
  async function proposed(outcome: 'purchased' | 'not_purchased') {
    const memberPartyId = uuidv7();
    const ledger = new PostgresLedger(owner);
    const accounts = new AccountService(owner, ledger);
    await accounts.provisionMember(memberPartyId);
    const wallet = await accounts.memberAccount(memberPartyId, 'wallet', 'USD');
    const partner = await accounts.systemAccount('partner_settlement', 'USD');
    await ledger.post({ idempotencyKey: `t2173-fund-${memberPartyId}`, kind: 'load', postings: [{ accountId: partner, currency: 'USD', amountMinor: 2_000n }, { accountId: wallet, currency: 'USD', amountMinor: -2_000n }] });
    const membership = await memberships.create({ idempotencyKey: `m-${memberPartyId}`, memberPartyId, funderPartyId: uuidv7(), funderEmail: 'funder@example.com', planCode: PLAN }, NOW);
    const orders = orderService(owner);
    const order = await orders.create({ idempotencyKey: `t2173-order-${memberPartyId}`, memberPartyId, membership, sku: SKU }, NOW);
    expect(order).toMatchObject({ state: 'charged', price: money(2_000n, 'USD'), credit: money(1_999n, 'USD') });
    await orders.transition(order.id, 'fulfilling', NOW);
    await openCase(owner, { kind: ADDON_FULFILMENT_UNKNOWN_CASE, dedupeKey: `${ADDON_FULFILMENT_UNKNOWN_CASE}:${order.id}`, severity: 'high', payload: { orderId: order.id, provider: order.provider }, now: NOW });
    const sold = { vendorOrderId: `vnd-${memberPartyId}`, iccid: iccid(), lpa: LPA };
    const proposal = await resolutions(appDb).propose(order.id, { outcome, note: "Read on the vendor's order list", ...(outcome === 'purchased' ? sold : {}) } as Parameters<AddonResolutions['propose']>[1], `t2173-propose-${memberPartyId}`, finA, NOW);
    return { id: order.id, provider: order.provider, membershipId: membership.id, wallet, proposalId: proposal.id, sold };
  }
  type Proposed = Awaited<ReturnType<typeof proposed>>;

  /** The fulfilment job's step for a sale the provider answers late. */
  const lateSale = (db: Database, p: Proposed) =>
    orderService(db).transition(p.id, 'fulfilled', NOW, {
      fulfilment: { iccid: p.sold.iccid, lpa: p.sold.lpa },
      guard: async (tx) => {
        if (!(await linkRef(tx, { entityType: 'addon_order', entityId: p.id, provider: p.provider, externalId: `late-${p.sold.vendorOrderId}` }))) throw new Error('The vendor order id is linked already');
      },
    });

  /** Runs `first` until it holds the order's row at `lock`, then `second` until it is seen waiting for it, then both to their ends. */
  async function overlap<A, B>(lock: string, first: (db: Database) => Promise<A>, waitsAt: string, second: (db: Database) => Promise<B>): Promise<[PromiseSettledResult<A>, PromiseSettledResult<B>]> {
    const names = roundNames('t2173', 'first', 'second');
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const parked = new Promise<void>((r) => (entered = r));
    let held = false;
    const a = first(
      side(names.first, async (sql) => {
        if (held || !sql.includes(lock)) return;
        held = true;
        entered();
        await gate;
      }),
    );
    const aEnd = Promise.allSettled([a]);
    await Promise.race([parked, a.then(() => { throw new Error('it ended before it held the order'); })]);
    const bEnd = Promise.allSettled([second(side(names.second))]);
    try {
      await waitForLockWait(owner, { like: `%${waitsAt}%`, waiter: names.second, holder: names.first });
    } finally {
      release();
    }
    const [[x], [y]] = await Promise.all([aEnd, bEnd]);
    return [x!, y!];
  }

  /** What is left of the order, by the database. */
  async function end(p: Proposed) {
    const one = async <R,>(sql: string, params: unknown[]): Promise<R[]> => (await owner.query<R>(sql, params)).rows;
    return {
      states: (await one<{ s: string }>('select to_state as s from addons.addon_order_event where order_id = $1 order by id', [p.id])).map((r) => r.s),
      journals: (await one<{ k: string }>(`select idempotency_key as k from ledger.journal where idempotency_key like $1 order by idempotency_key`, [`addon:${p.id}:%`])).map((r) => r.k.split(':')[2]),
      wallet: -(await new PostgresLedger(owner).balance(p.wallet, 'USD')),
      creditUsed: (await one<{ used: string }>(`select used::text as used from billing.entitlement_usage where membership_id = $1 and key = 'esim.dataGb'`, [p.membershipId]))[0]?.used,
      iccid: (await one<{ iccid: string | null }>(`select fulfilment->>'iccid' as iccid from addons.addon_order where id = $1`, [p.id]))[0]!.iccid,
      vendorIds: (await one<{ external_id: string }>(`select external_id from ops.external_ref where entity_type = 'addon_order' and entity_id = $1`, [p.id])).map((r) => r.external_id),
      request: (await one<{ status: string }>('select status from ops.approval_request where id = $1', [p.proposalId]))[0]!.status,
      decisions: (await one('select 1 from ops.approval_decision where request_id = $1', [p.proposalId])).length,
      case: (await one<{ status: string }>('select status from ops.case where dedupe_key = $1', [`${ADDON_FULFILMENT_UNKNOWN_CASE}:${p.id}`]))[0]!.status,
    };
  }
  const refunded = { states: ['created', 'charged', 'fulfilling', 'failed', 'refunded'], journals: ['charge', 'refund'], wallet: 2_000n, creditUsed: '0', iccid: null, vendorIds: [], request: 'approved', decisions: 2, case: 'resolved' };
  const sold = (p: Proposed, vendorOrderId: string) => ({ states: ['created', 'charged', 'fulfilling', 'fulfilled'], journals: ['charge'], wallet: 0n, creditUsed: '5', iccid: p.sold.iccid, vendorIds: [vendorOrderId] });
  const conflict = { status: 'rejected', reason: { code: 'IDEMPOTENCY_CONFLICT' } };
  const approve = (db: Database, p: Proposed, by: ResolutionActor) => resolutions(db).approve(p.id, p.proposalId, by, NOW);

  it.each(['not_purchased', 'purchased'] as const)('two approvals at once of a %s proposal: one decides, the other is refused, and the order has one end', async (outcome) => {
    const p = await proposed(outcome);
    const [a, b] = await overlap(RESOLUTION_LOCK, (db) => approve(db, p, finB), RESOLUTION_LOCK, (db) => approve(db, p, finC));
    const state = outcome === 'purchased' ? 'fulfilled' : 'refunded';
    expect(a).toMatchObject({ status: 'fulfilled', value: { status: 'approved', orderState: state } });
    expect(b).toMatchObject(conflict);
    const want = outcome === 'purchased' ? { ...sold(p, p.sold.vendorOrderId), request: 'approved', decisions: 2, case: 'resolved' } : refunded;
    expect(await end(p)).toEqual(want);
    // Asked again, it answers the end there is and moves nothing.
    expect(await approve(appDb, p, finC)).toMatchObject({ status: 'approved', orderState: state });
    expect(await end(p)).toEqual(want);
  });

  it('an approval ahead of the provider\'s late answer: the order is refunded and the late answer changes nothing', async () => {
    const p = await proposed('not_purchased');
    const [a, b] = await overlap(RESOLUTION_LOCK, (db) => approve(db, p, finB), STEP_LOCK, (db) => lateSale(db, p));
    expect(a).toMatchObject({ status: 'fulfilled', value: { status: 'approved', orderState: 'refunded' } });
    expect(b).toMatchObject(conflict);
    expect(await end(p)).toEqual(refunded);
  });

  it('the provider\'s late answer ahead of an approval: the order is fulfilled, the approval is refused and nothing is refunded', async () => {
    const p = await proposed('not_purchased');
    const [a, b] = await overlap(STEP_LOCK, (db) => lateSale(db, p), RESOLUTION_LOCK, (db) => approve(db, p, finB));
    expect(a).toMatchObject({ status: 'fulfilled', value: { state: 'fulfilled' } });
    expect(b).toMatchObject(conflict);
    expect(await end(p)).toEqual({ ...sold(p, `late-${p.sold.vendorOrderId}`), request: 'awaiting_second_approval', decisions: 1, case: 'open' });
  });
});
