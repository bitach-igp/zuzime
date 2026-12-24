// T-1832 on real Postgres (TST-ESIM-001, REQ-ESIM-001, REQ-MKT-001): two runs at once on one paid eSIM order make one purchase. PGlite is one
// connection and cannot overlap them. The first run is parked inside its claim, holding the order's row, until the second is seen waiting for that row
// (bounded, never slept for); then both run on. The services under test are `club_app`.
// Runs only when TEST_PG_URL (owner: seeds, the wait, the reads) and TEST_PG_URL_APP (`club_app`) both name a migrated Postgres 16. The market's
// orders are the US ones, with a provider, a party and keys that are random per run.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { EsimSimulator, type EsimPort } from '@zuz/ports';
import { CreditService } from '@zuz/api/addons/credit';
import { AddonOrderService } from '@zuz/api/addons/orders';
import { EntitlementService } from '@zuz/api/billing/entitlements';
import { PlanService } from '@zuz/api/billing/plans';
import type { Database, QueryResult, SqlClient } from '@zuz/api/db';
import { AccountService } from '@zuz/api/ledger/accounts';
import { PostgresLedger } from '@zuz/api/ledger/post';
import { createPgDatabase, type PgDatabase } from '@zuz/api/pg';
import { roundNames, tagTransaction, waitForLockWait } from '@zuz/api/test-pg-wait';
import { freshSimulatorIds } from '@zuz/api/test-sim-ids';
import { EsimFulfiller } from './fulfil.ts';

const ownerUrl = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = ownerUrl && appUrl ? describe : describe.skip;
const NOW = new Date();
const RUN = `t1832-${randomBytes(6).toString('hex')}`;
const SKU = `esim:${RUN}:IL-5GB-30D`;
const ROW_LOCK = 'from addons.addon_order where id = $1 for update';
const flags = { isOn: async (): Promise<boolean> => true };

run('two runs of eSIM fulfilment on real Postgres', { timeout: 60_000 }, () => {
  let owner: PgDatabase;
  let appDb: PgDatabase;

  beforeAll(async () => {
    owner = createPgDatabase(ownerUrl!, { max: 4 });
    appDb = createPgDatabase(appUrl!, { max: 8, statementTimeoutMs: 20_000 });
    expect((await appDb.query<{ u: string }>('select current_user as u')).rows[0]!.u).toBe('club_app');
    await owner.query(`insert into addons.catalogue_item (sku, kind, provider, vendor_sku, title, attributes, cost_minor, price_minor, currency, synced_at) values ($1, 'esim', $2, 'IL-5GB-30D', 'Israel 5 GB', '{}', 800, 1000, 'USD', now())`, [SKU, RUN]);
  }, 60_000);
  afterAll(async () => {
    await owner.close();
    await appDb.close();
  });

  const orderService = (db: Database): AddonOrderService => {
    const ledger = new PostgresLedger(db);
    return new AddonOrderService(db, ledger, new AccountService(db, ledger), new CreditService(new EntitlementService(db, new PlanService(db))), flags, 'US');
  };

  /** The pool as one worker sees it: every transaction carries its name; `after` sees each statement it has run. */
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

  it('two runs at once on one order make one purchase', async () => {
    const ledger = new PostgresLedger(owner);
    const accounts = new AccountService(owner, ledger);
    const member = uuidv7();
    await accounts.provisionMember(member);
    const wallet = await accounts.memberAccount(member, 'wallet', 'USD');
    const partner = await accounts.systemAccount('partner_settlement', 'USD');
    await ledger.post({ idempotencyKey: `${RUN}-fund`, kind: 'load', postings: [{ accountId: partner, currency: 'USD', amountMinor: 1_000n }, { accountId: wallet, currency: 'USD', amountMinor: -1_000n }] });
    const order = await orderService(owner).create({ idempotencyKey: `${RUN}-order`, memberPartyId: member, sku: SKU }, NOW);
    expect(order).toMatchObject({ state: 'charged', price: money(1_000n, 'USD') });

    const sim = new EsimSimulator(() => NOW);
    const tag = freshSimulatorIds([sim]);
    const calls: string[] = [];
    // The vendor's order ids are this run's own: the database keeps them.
    const port: EsimPort = {
      listPackages: (c) => sim.listPackages(c),
      getUsage: (i) => sim.getUsage(i),
      topUp: (i, s, k) => sim.topUp(i, s, k),
      order: async (sku, key) => {
        calls.push(key);
        const bought = await sim.order(sku, key);
        return { ...bought, orderId: `${bought.orderId}_${tag}` };
      },
    };

    const names = roundNames('t1832', 'first', 'second');
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const parked = new Promise<void>((r) => (entered = r));
    let held = false;
    const firstDb = side(names.first, async (sql) => {
      if (held || !sql.includes(ROW_LOCK)) return;
      held = true;
      entered();
      await gate;
    });
    const secondDb = side(names.second);
    const fulfil = (db: Database) => new EsimFulfiller(db, orderService(db), { provider: RUN, port }, flags, 'US').run(NOW);

    const first = fulfil(firstDb);
    await Promise.race([parked, first.then(() => { throw new Error('it ended before its claim'); })]);
    const second = fulfil(secondDb);
    try {
      await waitForLockWait(owner, { like: `%${ROW_LOCK}%`, waiter: names.second, holder: names.first });
    } finally {
      release();
    }
    const reports = await Promise.all([first, second]);

    expect(reports).toEqual([
      { bought: 1, refunded: 0, cases: 0, skipped: 0, errors: 0 },
      { bought: 0, refunded: 0, cases: 0, skipped: 1, errors: 0 },
    ]);
    expect(calls).toEqual([`addon:${order.id}:0`]);
    expect((await owner.query<{ state: string }>('select state from addons.addon_order where id = $1', [order.id])).rows).toEqual([{ state: 'fulfilled' }]);
    expect((await owner.query(`select 1 from ops.workflow_marker where kind = 'addon_purchase_attempt' and subject_id = $1`, [order.id])).rows).toHaveLength(1);
    expect((await owner.query(`select 1 from ops.external_ref where entity_type = 'addon_order' and entity_id = $1`, [order.id])).rows).toHaveLength(1);
  });
});
