// TST-WAL-006 on real Postgres (T-2060; REQ-WAL-006, REQ-FX-002): loads that share a quote take turns on its row, on two connections as
// `club_app`. PGlite is one connection and cannot overlap them. One side is parked with the quote's row in its hands until the other is seen
// waiting for it (bounded, never slept for). Runs only when TEST_PG_URL (owner: seeds, the wait, the reads) and TEST_PG_URL_APP (`club_app`:
// the services under test) both name a migrated Postgres 16. Every party, key and quote is random per run.
import { randomBytes, randomInt } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { BillingSimulator } from '@zuz/ports';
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
import { LoadService, runLoad, type LoadInput } from './loads.ts';

const ownerUrl = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = ownerUrl && appUrl ? describe : describe.skip;
const NOW = new Date('2026-12-25T09:00:00Z');
const EXPIRES = new Date(NOW.getTime() + 30_000);
const AFTER = new Date(NOW.getTime() + 31_000);
/** Above the waits of a test and its seeding. */
const TEST_MS = 40_000;
/** A load's claim of its quote, and a refusal's spending of it, as `pg_stat_activity` shows either. */
const QUOTE_LOCK = 'update ops.fx_quote set spent_key%';
const CLAIM = (sql: string) => sql.startsWith('update ops.fx_quote') && sql.includes('coalesce(spent_at');
const VOID = (sql: string) => sql.startsWith('update ops.fx_quote') && sql.includes('spent_key is null') && !sql.includes('coalesce');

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

run('TST-WAL-006: loads that share a quote take turns on real Postgres (T-2060)', { timeout: TEST_MS }, () => {
  let owner: PgDatabase;
  let appDb: PgDatabase;
  let host: SimulatorHost;
  let rateId = '';

  beforeAll(async () => {
    owner = createPgDatabase(ownerUrl!, { max: 4 });
    appDb = createPgDatabase(appUrl!, { max: 8, statementTimeoutMs: 20_000 });
    expect((await appDb.query<{ u: string }>('select current_user as u')).rows[0]!.u).toBe('club_app');
    host = new SimulatorHost();
    freshSimulatorIds([host]);
    rateId = uuidv7();
    // A superseded rate of its own, for the quotes to name: the one active rate is other files'.
    await owner.query(`insert into ops.fx_rate (id, pair, version, mid_scaled, source, status, proposed_by) values ($1, 'USD/ILS', $2, 3700000, 'port', 'superseded', 'worker')`, [rateId, randomInt(1_000_000, 100_000_000)]);
  }, 90_000);
  afterAll(async () => { await owner.close(); await appDb.close(); });

  const service = (db: Database): LoadService => {
    const ledger = new PostgresLedger(db);
    return new LoadService({
      db, port: host.simulators.funding, ledger, accounts: new AccountService(db, ledger), transfers: new TransferService(db, 'US'), memberships: new MembershipService(db, new PlanService(db), new BillingSimulator()),
      flags: new StaticFlags(undefined, { 'wallet.enabled': true }), provider: 'simulator',
    });
  };

  /** An active member with a live load quote of their own. */
  async function round() {
    const party = uuidv7();
    const quoteId = `cq_${uuidv7()}`;
    const key = () => `t2060-${randomBytes(6).toString('hex')}`;
    await owner.query(`insert into identity.user_account (party_id, phone_index, phone_sealed, status, created_at) values ($1, $2, $2, 'active', $3)`, [party, randomBytes(16), NOW]);
    await new AccountService(owner, new PostgresLedger(owner)).provisionMember(party);
    await owner.query(
      `insert into ops.fx_quote (id, party_id, idempotency_key, from_minor, from_currency, to_currency, rate_scaled, markup_bps, total_minor, markup_minor, rate_id, rate_version, market, expires_at, created_at, load_member_party_id)
       values ($1, $2, $3, 10000, 'USD', 'ILS', 3700000, 100, 36630, 370, $4, 1, 'US', $5, $6, $2)`, [quoteId, party, key(), rateId, EXPIRES, NOW]);
    const input: LoadInput = { payerPartyId: party, memberPartyId: party, method: 'card', amount: money(10_000n, 'USD'), purse: 'ILS', quoteId, paymentMethodId: 'pm_ok' };
    const made = async () => (await owner.query<{ idempotency_key: string }>('select idempotency_key from ops.transfer where from_party_id = $1', [party])).rows.map((r) => r.idempotency_key);
    return { input, key, made };
  }
  const outcome = <T,>(p: Promise<T>) => p.then((value) => ({ value, code: undefined, spent: undefined }), (e: { code?: string; extra?: { quoteSpent?: boolean } }) => ({ value: undefined, code: e.code, spent: e.extra?.quoteSpent }));

  /** `first` is parked after `at`; `second` is started, seen waiting for the quote's row, and then both finish. */
  async function inTurn(at: (sql: string) => boolean, first: { key: string; now: Date; input: LoadInput }, second: { key: string; now: Date; input: LoadInput }) {
    const names = roundNames('t2060', 'first', 'second');
    const held = side(appDb, names.first, at);
    const a = outcome(runLoad(service(held.db), first.input, first.key, first.now));
    let b: typeof a;
    try {
      await Promise.race([held.entered, a]);
      expect(held.held()).toBe(true);
      b = outcome(runLoad(service(side(appDb, names.second).db), second.input, second.key, second.now));
      await waitForLockWait(owner, { like: QUOTE_LOCK, waiter: names.second, holder: names.first });
    } finally {
      held.release();
    }
    return [await a, await b] as const;
  }

  it('two loads of one quote: one is made and the other is refused', async () => {
    const r = await round();
    const [one, two] = [r.key(), r.key()];
    const [a, b] = await inTurn(CLAIM, { key: one, now: NOW, input: r.input }, { key: two, now: NOW, input: r.input });
    expect(a.value?.transfer.state).toBe('settled');
    // Refused by its claim, after the price was read (T-2061).
    expect(b).toMatchObject({ code: 'QUOTE_EXPIRED', spent: true });
    expect(await r.made()).toEqual([one]);
  });

  it('a late repeat of a key waits for the load that claimed the quote and answers as its replay', async () => {
    const r = await round();
    const key = r.key();
    const [a, b] = await inTurn(CLAIM, { key, now: NOW, input: r.input }, { key, now: AFTER, input: r.input });
    // Once the claim commits both go on together, so either may meet the load mid-step (409 IDEMPOTENCY_CONFLICT): never a quote's refusal.
    for (const code of [a.code, b.code]) expect([undefined, 'IDEMPOTENCY_CONFLICT']).toContain(code);
    const again = await runLoad(service(appDb), r.input, key, AFTER);
    expect(again.transfer.state).toBe('settled');
    for (const seen of [a.value, b.value]) if (seen) expect(seen.transfer.id).toBe(again.transfer.id);
    expect(await r.made()).toEqual([key]);
  });

  it('a late repeat that is refused first leaves the earlier request nothing to make', async () => {
    const r = await round();
    const key = r.key();
    // `first` is the late one: refused, and parked with the spent quote's row. `second` was priced while the quote looked live.
    const names = roundNames('t2060', 'late', 'early');
    const priced = side(appDb, names.early, (sql) => sql.includes('select total_minor::text'));
    const early = outcome(runLoad(service(priced.db), r.input, key, NOW));
    const refusing = side(appDb, names.late, VOID);
    let late: typeof early;
    try {
      await Promise.race([priced.entered, early]);
      expect(priced.held()).toBe(true);
      late = outcome(runLoad(service(refusing.db), r.input, key, AFTER));
      await Promise.race([refusing.entered, late]);
      expect(refusing.held()).toBe(true);
      priced.release();
      await waitForLockWait(owner, { like: QUOTE_LOCK, waiter: names.early, holder: names.late });
    } finally {
      priced.release();
      refusing.release();
    }
    expect(await late).toMatchObject({ code: 'QUOTE_EXPIRED', spent: true });
    expect(await early).toMatchObject({ code: 'QUOTE_EXPIRED', spent: true });
    expect(await r.made()).toEqual([]);
  });
});
