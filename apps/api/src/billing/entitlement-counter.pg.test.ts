// T-1429 (TST-PAY-002, TST-ESIM-002): the entitlement counter on real Postgres. PGlite is one connection, so `entitlement-counter.test.ts` cannot overlap
// two consumes; here a row lock orders them. G1: two consumes of 40 under distinct keys against a counter at 40 of 100, both parked on the usage row
// by an owner transaction: exactly one passes (the upsert's `where` re-reads the committed row). G2: two consumes under ONE key: one row, +30, neither
// throws. G3: the same service as `club_jit` (card.spend's role): consume, a refusal and giveBack with no privilege error. G4 and G5 (T-2173): the
// credit's use and the order's row are one transaction, so a second order waits for the first: one that is written keeps the credit (G4), one that is
// not written uses none of it (G5). G6: the same key twice at once answers the one order. Each order expects the price with the credit: in G4 the second is 409 (T-2225).
// Runs only when TEST_PG_URL (owner: seeds, the row lock, `pg_stat_activity`), TEST_PG_URL_APP (`club_app`: every service in G1 and G2) and
// TEST_PG_JIT_URL (`club_jit`, G3) all name a migrated Postgres 16; see handoff/desktop/T-1429-entitlement-counter-race.md. A skip is a failure there.
// "Waiting" is observed in `pg_stat_activity` (bounded 10 s), never slept for. Every plan code, party and key is random per run.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { BillingSimulator } from '@zuz/ports';
import { CreditService } from '../addons/credit.ts';
import { AddonOrderService } from '../addons/orders.ts';
import type { Database, QueryResult, SqlClient } from '../db.ts';
import { AccountService } from '../ledger/accounts.ts';
import { PostgresLedger } from '../ledger/post.ts';
import { roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { EntitlementService, periodStart, type MembershipRef } from './entitlements.ts';
import { MembershipService } from './memberships.ts';
import { PlanService } from './plans.ts';

const ownerUrl = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const jitUrl = process.env['TEST_PG_JIT_URL'];
const run = ownerUrl && appUrl && jitUrl ? describe : describe.skip;
const NOW = new Date('2026-12-10T09:00:00Z');
const KEY = 't.cap';
const WAIT_MS = 10_000;
const rnd = () => randomBytes(6).toString('hex');
const ORDER_INSERT = 'insert into addons.addon_order (';

run('the entitlement counter on real Postgres', () => {
  let owner: PgDatabase;
  let app: PgDatabase;
  let jit: PgDatabase;
  let appSvc: EntitlementService;
  let jitSvc: EntitlementService;
  const planCode = `t1429-${rnd()}`;
  let memberships: MembershipService;

  beforeAll(async () => {
    owner = createPgDatabase(ownerUrl!, { max: 4 });
    app = createPgDatabase(appUrl!, { max: 4, statementTimeoutMs: 20_000 });
    jit = createPgDatabase(jitUrl!, { max: 4, statementTimeoutMs: 20_000 });
    expect((await app.query<{ u: string }>('select current_user as u')).rows[0]!.u).toBe('club_app');
    expect((await jit.query<{ u: string }>('select current_user as u')).rows[0]!.u).toBe('club_jit');
    const plans = new PlanService(owner);
    const sim = new BillingSimulator();
    freshSimulatorIds([sim]); // the database outlives the run: a second run must not meet the first run's vendor ids
    memberships = new MembershipService(owner, plans, sim);
    await plans.ensurePlan(planCode, planCode);
    await plans.createVersion({ planCode, price: money(4_900n, 'USD'), termMonths: 10, entitlements: { [KEY]: { limit: '100', unit: 'minor', period: 'month' } }, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
    appSvc = new EntitlementService(app, new PlanService(app));
    jitSvc = new EntitlementService(jit, new PlanService(jit));
  }, 60_000);
  afterAll(async () => { await owner.close(); await app.close(); await jit.close(); });

  async function member(): Promise<MembershipRef> {
    const memberPartyId = uuidv7();
    return memberships.create({ idempotencyKey: `m-${memberPartyId}`, memberPartyId, funderPartyId: uuidv7(), funderEmail: 'funder@example.com', planCode }, NOW);
  }
  const start = (m: MembershipRef) => periodStart('month', NOW, new Date(m.createdAt));
  const usedOf = async (m: MembershipRef) => (await owner.query<{ used: string }>('select used::text as used from billing.entitlement_usage where membership_id = $1 and key = $2', [m.id, KEY])).rows[0]?.used;
  const usedKey = async (m: MembershipRef) => (await owner.query<{ used: string }>(`select used::text as used from billing.entitlement_usage where membership_id = $1 and key = 'esim.dataGb'`, [m.id])).rows[0]?.used;
  const consumptionKeys = async (m: MembershipRef) => (await owner.query<{ k: string }>('select idempotency_key as k from billing.entitlement_consumption where membership_id = $1 order by idempotency_key collate "C"', [m.id])).rows.map((r) => r.k);

  /** Holds `select ... for update` on the member's usage row (seeded at 40) in an open owner transaction until `release()`. */
  async function holdRow(m: MembershipRef): Promise<{ release: () => void; done: Promise<void> }> {
    await owner.query('insert into billing.entitlement_usage (membership_id, key, period_start, used) values ($1, $2, $3, 40)', [m.id, KEY, start(m)]);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const got = new Promise<void>((r) => (locked = r));
    const done = owner.transaction(async (tx) => {
      await tx.query('select 1 from billing.entitlement_usage where membership_id = $1 and key = $2 for update', [m.id, KEY]);
      locked();
      await gate;
    });
    await got;
    return { release, done };
  }
  /** Polls until at least `n` club_app backends touching the entitlement tables wait on a lock. */
  async function waitForWaiters(n: number): Promise<void> {
    const deadline = Date.now() + WAIT_MS;
    for (;;) {
      const r = await owner.query<{ c: string }>(`select count(*)::text as c from pg_stat_activity where usename = 'club_app' and wait_event_type = 'Lock' and query like '%billing.entitlement_%'`);
      if (Number(r.rows[0]!.c) >= n) return;
      if (Date.now() > deadline) throw new Error(`fewer than ${n} consumes waiting on a lock after ${WAIT_MS} ms`);
      await new Promise((r2) => setTimeout(r2, 25));
    }
  }

  it('G1 two overlapping consumes of 40 at 40 of 100 under distinct keys: exactly one passes, used 80', async () => {
    const m = await member();
    const [a, b] = [`g1a-${rnd()}`, `g1b-${rnd()}`];
    const hold = await holdRow(m);
    try {
      const p = [appSvc.consume(m, KEY, 40n, a, NOW), appSvc.consume(m, KEY, 40n, b, NOW)].map((x) => x.then((v) => ({ ok: true as const, v }), (e: unknown) => ({ ok: false as const, e })));
      await waitForWaiters(2);
      hold.release();
      await hold.done;
      const res = await Promise.all(p);
      const passed = res.filter((r) => r.ok);
      const refused = res.filter((r) => !r.ok);
      expect(passed).toHaveLength(1);
      expect(refused).toHaveLength(1);
      expect(refused[0]).toMatchObject({ e: { code: 'LIMIT_EXCEEDED', extra: { remaining: '20', key: KEY } } });
      expect(await usedOf(m)).toBe('80');
      const winner = res[0]!.ok ? a : b;
      expect(await consumptionKeys(m)).toEqual([winner]);
    } finally {
      hold.release();
      await hold.done.catch(() => undefined);
    }
  }, 60_000);

  it('G2 two concurrent consumes of 30 under ONE key: one row, +30, neither throws', async () => {
    const m = await member();
    const k = `g2-${rnd()}`;
    const hold = await holdRow(m);
    try {
      const p = [appSvc.consume(m, KEY, 30n, k, NOW), appSvc.consume(m, KEY, 30n, k, NOW)];
      await waitForWaiters(2);
      hold.release();
      await hold.done;
      await expect(Promise.all(p)).resolves.toHaveLength(2);
      expect(await usedOf(m)).toBe('70');
      expect(await consumptionKeys(m)).toEqual([k]);
    } finally {
      hold.release();
      await hold.done.catch(() => undefined);
    }
  }, 60_000);

  it('G3 as club_jit: a consume within the limit commits, one over it is refused, and giveBack works, with no privilege error', async () => {
    const m = await member();
    const k = `g3-${rnd()}`;
    expect((await jitSvc.consume(m, KEY, 60n, k, NOW)).remaining).toBe(40n);
    await expect(jitSvc.consume(m, KEY, 41n, `g3b-${rnd()}`, NOW)).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED', extra: { remaining: '40', key: KEY } });
    expect(await usedOf(m)).toBe('60');
    const k2 = `g3c-${rnd()}`;
    await jitSvc.consume(m, KEY, 30n, k2, NOW);
    await jitSvc.giveBack(k, `${k}:back`);
    await jitSvc.giveBack(k, `${k}:back`);
    // 90 used, 60 handed back once: 30 (a second decrement would leave 0).
    expect(await usedOf(m)).toBe('30');
    expect(await consumptionKeys(m)).toEqual([k, k2, `${k}:back`].sort());
  }, 60_000);

  /** The pool as one request sees it: every transaction carries its name; `after` sees each statement it has run. */
  const side = (name: string, after: (sql: string) => Promise<void> = async () => undefined): Database => {
    const transaction = <T,>(fn: (tx: SqlClient) => Promise<T>): Promise<T> =>
      app.transaction(async (raw) => {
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
  const orderService = (db: Database): AddonOrderService => {
    const ledger = new PostgresLedger(db);
    return new AddonOrderService(db, ledger, new AccountService(db, ledger), new CreditService(new EntitlementService(db, new PlanService(db))), { isOn: async () => true });
  };

  /**
   * A member with a 5 GB credit and an empty wallet, two orders of 5 GB, under their own keys unless `sameKey`. The first is parked in its transaction just after its
   * order insert; the second is then seen waiting for it on the credit's counter, and both run on. `firstFails` throws where the first is parked.
   */
  async function twoOrders(firstFails: boolean, sameKey = false) {
    const tag = rnd();
    const plans = new PlanService(owner);
    await plans.ensurePlan(`t2173-${tag}`, `t2173-${tag}`);
    await plans.createVersion({ planCode: `t2173-${tag}`, price: money(4_900n, 'USD'), termMonths: 10, entitlements: { 'esim.dataGb': { limit: '5', unit: 'gb', period: 'month' } }, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
    const sku = `esim:t2173-${tag}:IL-5GB-30D`;
    await owner.query(`insert into addons.catalogue_item (sku, kind, provider, vendor_sku, title, attributes, cost_minor, price_minor, currency, synced_at) values ($1, 'esim', $2, 'IL-5GB-30D', 'Israel 5 GB', '{"dataGb": 5}', 800, 1000, 'USD', now())`, [sku, `t2173-${tag}`]);
    const memberPartyId = uuidv7();
    const ledger = new PostgresLedger(owner);
    await new AccountService(owner, ledger).provisionMember(memberPartyId);
    const membership = await memberships.create({ idempotencyKey: `m-${memberPartyId}`, memberPartyId, funderPartyId: uuidv7(), funderEmail: 'funder@example.com', planCode: `t2173-${tag}` }, NOW);

    const names = roundNames('t2173', 'first', 'second');
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const parked = new Promise<void>((r) => (entered = r));
    let held = false;
    const firstDb = side(names.first, async (sql) => {
      if (held || !sql.includes(ORDER_INSERT)) return;
      held = true;
      entered();
      await gate;
      if (firstFails) throw new Error('the order is not written');
    });
    // Each request expects the price with the credit (T-2225).
    const order = (db: Database, key: string) => orderService(db).create({ idempotencyKey: key, memberPartyId, membership, sku, expectedPrice: money(0n, 'USD') }, NOW);
    const first = order(firstDb, `${tag}-first`);
    const firstEnd = Promise.allSettled([first]);
    await Promise.race([parked, first.then(() => { throw new Error('it ended before its order insert'); })]);
    const secondEnd = Promise.allSettled([order(side(names.second), `${tag}-${sameKey ? 'first' : 'second'}`)]);
    try {
      await waitForLockWait(owner, { like: '%insert into billing.entitlement_usage%', waiter: names.second, holder: names.first });
    } finally {
      release();
    }
    const [[a], [b]] = await Promise.all([firstEnd, secondEnd]);
    const written = (await owner.query<{ id: string; key: string; credit: string; state: string }>('select id::text as id, idempotency_key as key, credit_minor::text as credit, state from addons.addon_order where member_party_id = $1', [memberPartyId])).rows;
    return { tag, membership, a: a!, b: b!, written };
  }

  it('G4 two orders at once against one credit: the one written has it, the other is answered with the price now and leaves nothing', async () => {
    const r = await twoOrders(false);
    expect(r.a).toMatchObject({ status: 'fulfilled', value: { state: 'charged', credit: money(1_000n, 'USD'), price: money(0n, 'USD') } });
    expect(r.b).toMatchObject({ status: 'rejected', reason: { code: 'QUOTE_EXPIRED', extra: { price: '1000', currency: 'USD' } } });
    expect(r.written).toMatchObject([{ key: `${r.tag}-first`, credit: '1000', state: 'charged' }]);
    expect(await usedKey(r.membership)).toBe('5');
    expect(await consumptionKeys(r.membership)).toEqual([`addon:${r.written[0]!.id}`]);
  }, 60_000);

  it('G5 an order that is not written uses no credit: the order waiting for it gets the credit', async () => {
    const r = await twoOrders(true);
    expect(r.a).toMatchObject({ status: 'rejected', reason: { message: 'the order is not written' } });
    expect(r.b).toMatchObject({ status: 'fulfilled', value: { state: 'charged', credit: money(1_000n, 'USD'), price: money(0n, 'USD') } });
    expect(r.written).toMatchObject([{ key: `${r.tag}-second`, credit: '1000', state: 'charged' }]);
    expect(await usedKey(r.membership)).toBe('5');
    expect(await consumptionKeys(r.membership)).toEqual([`addon:${r.written[0]!.id}`]);
  }, 60_000);

  it('G6 one key twice at once: both answer the one order, with the credit it has', async () => {
    const r = await twoOrders(false, true);
    expect(r.written).toMatchObject([{ key: `${r.tag}-first`, credit: '1000', state: 'charged' }]);
    const answered = { status: 'fulfilled', value: { id: r.written[0]!.id, credit: money(1_000n, 'USD') } };
    expect(r.a).toMatchObject(answered);
    expect(r.b).toMatchObject(answered);
    expect(await usedKey(r.membership)).toBe('5');
    expect(await consumptionKeys(r.membership)).toEqual([`addon:${r.written[0]!.id}`]);
  }, 60_000);
});
