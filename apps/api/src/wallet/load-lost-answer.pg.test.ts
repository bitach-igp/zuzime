// T-2024 on real Postgres (REQ-WAL-001, REQ-WAL-005): a repeat of a load's request and the sweep that finds no such load at the vendor take turns on
// the load's row, on two connections as `club_app`. PGlite is one connection and cannot overlap them. One side is parked with the row in its hands
// until the other is seen waiting for it (bounded, never slept for): noted first, the request keeps the load; ended first, the load is not asked for.
// Runs only when TEST_PG_URL (owner: seeds, the wait, the reads) and TEST_PG_URL_APP (`club_app`: the services under test) both name a
// migrated Postgres 16. Every party and key is random per run.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { BillingSimulator, FundingError, type FundingPort } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { StaticFlags } from '../billing/capabilities.ts';
import { MembershipService } from '../billing/memberships.ts';
import { PlanService } from '../billing/plans.ts';
import type { Database, QueryResult } from '../db.ts';
import { AccountService } from '../ledger/accounts.ts';
import { PostgresLedger } from '../ledger/post.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';
import { TransferService } from '../transfers/service.ts';
import { LoadMoved } from './load-workflow.ts';
import { LoadService, NO_CHARGE_FOUND, runLoad, type LoadInput } from './loads.ts';

const ownerUrl = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = ownerUrl && appUrl ? describe : describe.skip;
const NOW = new Date('2026-12-23T09:00:00Z');
/** Above the waits of a test and its seeding. */
const TEST_MS = 40_000;
/** The lock of the load's row, as either side takes it. */
const ROW_LOCK = 'select % from ops.transfer where id = $1 for update%';

const gate = () => {
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  return { open, opened };
};

/** The pool as one process sees it: every transaction carries its name, and the first statement `at` matches is parked after it answered, until `release`. */
function side(base: Database, name: string, at?: (sql: string) => boolean) {
  const [entered, released] = [gate(), gate()];
  let held = false;
  const transaction: Database['transaction'] = (fn) => base.transaction(async (raw) => {
    await tagTransaction(raw, name);
    return fn({
      query: async <R,>(t: string, p?: readonly unknown[]): Promise<QueryResult<R>> => {
        const r = await raw.query<R>(t, p);
        if (!held && at?.(t)) {
          held = true;
          entered.open();
          await released.opened;
        }
        return r;
      },
    });
  });
  const db: Database = { transaction, query: (t, p) => transaction((tx) => tx.query(t, p)) };
  return { db, entered: entered.opened, release: released.open, held: () => held };
}

run('TST-WAL-001: a repeat of a load and the sweep that ends it take turns on real Postgres (T-2024)', { timeout: TEST_MS }, () => {
  let owner: PgDatabase;
  let appDb: PgDatabase;
  let sim: FundingPort;

  beforeAll(async () => {
    owner = createPgDatabase(ownerUrl!, { max: 4 });
    appDb = createPgDatabase(appUrl!, { max: 8, statementTimeoutMs: 20_000 });
    expect((await appDb.query<{ u: string }>('select current_user as u')).rows[0]!.u).toBe('club_app');
    const host = new SimulatorHost();
    freshSimulatorIds([host]);
    sim = host.simulators.funding;
  }, 90_000);
  afterAll(async () => { await owner.close(); await appDb.close(); });

  const service = (db: Database, createLoad: FundingPort['createLoad']): LoadService => {
    const port: FundingPort = { createLoad, findLoad: (c, k) => sim.findLoad!(c, k), getLoad: (id) => sim.getLoad(id), refund: (i, k) => sim.refund(i, k), getRefund: (id) => sim.getRefund(id), parseWebhook: (h, b) => sim.parseWebhook(h, b) };
    const ledger = new PostgresLedger(db);
    return new LoadService({
      db, port, ledger, accounts: new AccountService(db, ledger), transfers: new TransferService(db, 'US'), memberships: new MembershipService(db, new PlanService(db), new BillingSimulator()),
      flags: new StaticFlags(undefined, { 'wallet.enabled': true }), provider: 'simulator',
    });
  };
  const never: FundingPort['createLoad'] = async () => { throw new Error('no load is asked for here'); };

  /** One active member's load whose only request, an hour ago, did not reach the vendor. */
  async function unanswered() {
    const party = uuidv7();
    const key = `t2024-${randomBytes(6).toString('hex')}`;
    await owner.query(`insert into identity.user_account (party_id, phone_index, phone_sealed, status, created_at) values ($1, $2, $2, 'active', $3)`, [party, randomBytes(16), NOW]);
    const input: LoadInput = { payerPartyId: party, memberPartyId: party, method: 'card', amount: money(5_000n, 'USD'), paymentMethodId: 'pm_ok' };
    const lost = service(owner, async () => { throw new FundingError('PROVIDER_UNAVAILABLE', 'lost'); });
    await expect(runLoad(lost, input, key, NOW)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    const transfers = new TransferService(owner, 'US');
    const transfer = (await transfers.byKey(key))!;
    await owner.query(`update ops.workflow_marker set created_at = created_at - interval '1 hour' where kind = 'load_sent' and subject_id = $1`, [transfer.id]);
    const count = async (sql: string) => (await owner.query<{ n: number }>(`select count(*)::int as n from ${sql}`, [transfer.id])).rows[0]!.n;
    const requests = () => count(`ops.workflow_marker where kind = 'load_sent' and subject_id = $1`);
    const before = await requests();
    return {
      input, key, transfer, get: async () => (await transfers.get(transfer.id))!,
      noted: async () => (await requests()) - before,
      journals: () => count('ledger.journal where transfer_id = $1'),
    };
  }

  it('the request is noted first: the sweep waits for it and leaves the load submitted, and the charge is booked once', async () => {
    const l = await unanswered();
    const names = roundNames('t2024', 'send', 'sweep');
    // The note of the request, the only marker written with the database's clock.
    const sender = side(appDb, names.send, (sql) => sql.includes('insert into ops.workflow_marker') && sql.includes('clock_timestamp()'));
    const charge = gate();
    const asked: string[] = [];
    const repeat = runLoad(service(sender.db, async (i, k) => {
      asked.push(k);
      await charge.opened;
      return sim.createLoad(i, k);
    }), l.input, l.key, NOW);
    repeat.catch(() => undefined);
    try {
      await Promise.race([sender.entered, repeat.catch(() => undefined)]);
      expect(sender.held()).toBe(true);
      const swept = service(side(appDb, names.sweep).db, never).findUnlinked(l.transfer, NOW);
      swept.catch(() => undefined);
      await waitForLockWait(owner, { like: ROW_LOCK, waiter: names.sweep, holder: names.send });
      sender.release();
      expect(await swept).toMatchObject({ after: { state: 'submitted' } });
      expect(await l.get()).toMatchObject({ state: 'submitted' });
      expect(await l.noted()).toBe(1);
    } finally {
      sender.release();
      charge.open();
    }
    expect(await repeat).toMatchObject({ transfer: { id: l.transfer.id, state: 'settled' } });
    expect(asked).toEqual([l.key]);
    expect(await l.journals()).toBe(1);
  });

  it('the sweep decides first: the request waits for it, is told the load has moved and asks the vendor for nothing', async () => {
    const l = await unanswered();
    const names = roundNames('t2024', 'send', 'sweep');
    // Its last look at the requests, in the transaction that ends the load.
    const sweeper = side(appDb, names.sweep, (sql) => sql.includes('make_interval') && sql.includes('ops.workflow_marker'));
    const swept = service(sweeper.db, never).findUnlinked(l.transfer, NOW);
    swept.catch(() => undefined);
    const asked: string[] = [];
    const sender = service(side(appDb, names.send).db, async (i, k) => {
      asked.push(k);
      return sim.createLoad(i, k);
    });
    let pulled: Promise<unknown>;
    try {
      await Promise.race([sweeper.entered, swept.catch(() => undefined)]);
      expect(sweeper.held()).toBe(true);
      pulled = sender.pull(l.input, l.key);
      pulled.catch(() => undefined);
      await waitForLockWait(owner, { like: ROW_LOCK, waiter: names.send, holder: names.sweep });
    } finally {
      sweeper.release();
    }
    expect(await swept).toMatchObject({ after: { state: 'failed', failureCode: NO_CHARGE_FOUND } });
    const told = await pulled.then(() => undefined, (e: unknown) => e);
    expect(told).toBeInstanceOf(LoadMoved);
    expect(told).toMatchObject({ transfer: { id: l.transfer.id, state: 'failed' } });
    expect(await runLoad(sender, l.input, l.key, NOW)).toMatchObject({ replayed: true, transfer: { state: 'failed', failureCode: NO_CHARGE_FOUND } });
    expect(asked).toEqual([]);
    expect(await l.noted()).toBe(0);
    expect(await l.journals()).toBe(0);
  });
});
