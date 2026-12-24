// T-2103 (TST-INS-006, TST-INS-023; REQ-INS-006, REQ-INS-023, REQ-LED-001) on real Postgres, as `club_app` over separate connections: of a purse payment and
// a US collection of one fee begun together exactly one goes on; a fee paid twice at once has one journal, one settled transfer and one event; and the posting
// of a payment and the ending of its attempt take turns on the transfer's row. One side is parked while it holds the lock until the other is seen waiting
// for it (bounded, never slept for); PGlite is one connection and cannot overlap them.
// Runs only when TEST_PG_URL (owner: seeds, the wait, the reads) and TEST_PG_URL_APP (`club_app`: the services under test) both name a
// migrated Postgres 16; CI's `postgres` job runs it. Every institution, party and fee is random per run.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { InstitutionBankingSimulator, type ProviderRegistry } from '@zuz/ports';
import { AuditService } from '../audit/service.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import type { Database, QueryResult, SqlClient } from '../db.ts';
import { AccountService } from '../ledger/accounts.ts';
import { PostgresLedger } from '../ledger/post.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';
import { TransferService } from '../transfers/service.ts';
import { CollectionsService, feeKey } from './collections.ts';
import { UsCollections } from './us-collections.ts';

const ownerUrl = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = ownerUrl && appUrl ? describe : describe.skip;
const NOW = new Date();
const PRICE = 5_000n;
/** Above the waits of a test and its seeding. */
const TEST_MS = 60_000;

/** Parks right after the first statement that matches was answered, until `release`. */
function park(match: (sql: string, params?: readonly unknown[]) => boolean) {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let enter!: () => void;
  const entered = new Promise<void>((r) => (enter = r));
  let held = false;
  const after = async (sql: string, params?: readonly unknown[]): Promise<void> => {
    if (held || !match(sql, params)) return;
    held = true;
    enter();
    await gate;
  };
  return { entered, release, after };
}
type Park = ReturnType<typeof park>;
/** The statements that wait, or are waited for. */
const FEE_ROW = 'from org.fee_item where id = $1 for update';
const FEE_ROWS = 'from org.fee_item where id = any($1::uuid[]) order by id for update';
const TRANSFER_ROW = 'from ops.transfer where id = $1 for update';
const at = (text: string): Park => park((sql) => sql.includes(text));
const recordsFailed = (): Park => park((sql, params) => sql.includes('update ops.transfer set state') && params?.[1] === 'failed');

/** The pool as one process sees it: every transaction carries its name, and a lock that is not granted in time is an error. */
const side = (base: Database, name: string, ...parks: readonly Park[]): Database => {
  const transaction = <T,>(fn: (tx: SqlClient) => Promise<T>): Promise<T> =>
    base.transaction(async (raw) => {
      await raw.query(`set local lock_timeout = '15s'`);
      await tagTransaction(raw, name);
      return fn({
        query: async <R,>(t: string, p?: readonly unknown[]): Promise<QueryResult<R>> => {
          const r = await raw.query<R>(t, p);
          for (const x of parks) await x.after(t, p);
          return r;
        },
      });
    });
  return { transaction, query: (t, p) => transaction((tx) => tx.query(t, p)) };
};
const quiet = <T,>(p: Promise<T>) => p.then((v): unknown => v, (e: unknown): unknown => e);
const reached = (entered: Promise<void>, by: Promise<unknown>, what: string) => Promise.race([entered, by.then(() => { throw new Error(`it ended before ${what}`); })]);

run('a fee is paid from the purse or collected in the US, never both, on real Postgres', { timeout: TEST_MS }, () => {
  let owner: PgDatabase;
  let appDb: PgDatabase;
  const inst = uuidv7();
  const sim = new InstitutionBankingSimulator();
  freshSimulatorIds([sim]);
  let entityRef = '';

  /** The purse side of one process. */
  function purseOn(db: Database) {
    const ledger = new PostgresLedger(db);
    const accounts = new AccountService(db, ledger);
    const transfers = new TransferService(db, 'IL');
    const collections = new CollectionsService(db, ledger, accounts, transfers, new StaticFlags(undefined, { 'institutions.money': true }));
    return { ledger, accounts, transfers, collections };
  }
  /** The US side of one process. */
  const usOn = (db: Database) =>
    new UsCollections({
      db,
      flags: new StaticFlags(undefined, { 'institutions.usBanking': true }),
      audit: new AuditService(db),
      kyb: { require: async () => undefined } as never,
      registry: { resolve: () => sim } as unknown as ProviderRegistry,
      usBanking: { account: async () => ({ status: 'approved', ref: entityRef, provider: 'crowded', market: 'IL' }) } as never,
    });

  beforeAll(async () => {
    owner = createPgDatabase(ownerUrl!, { max: 4 });
    appDb = createPgDatabase(appUrl!, { max: 16, statementTimeoutMs: 20_000 });
    expect((await appDb.query<{ u: string }>('select current_user as u')).rows[0]!.u).toBe('club_app');
    await owner.query(`insert into org.institution (id, name, market) values ($1, 'T-2103 School', 'IL')`, [inst]);
    entityRef = (await sim.createEntity({ holder: 'institution', institutionId: inst, legalName: 'Friends', ein: '12-3456789', idempotencyKey: `t2103-${inst}` })).entityRef;
    sim.decide(entityRef);
  });
  afterAll(async () => {
    await owner.close();
    await appDb.close();
  });

  /** A member holding exactly their one fee, billed in a batch that can be collected in the US. */
  async function round() {
    const { accounts, ledger } = purseOn(owner);
    const [party, fee, batch] = [uuidv7(), uuidv7(), uuidv7()];
    await owner.query(`insert into org.fee_batch (id, idempotency_key, institution_id, description, amount_minor, currency, due_at, member_count, request_hash, created_by, created_at) values ($1, $2, $3, 'Trip', $4, 'USD', '2027-03-31', 1, 'h', $5, $6)`, [batch, `batch-${batch}`, inst, PRICE.toString(), party, NOW]);
    await owner.query(`insert into org.fee_item (id, institution_id, member_party_id, description, amount_minor, currency, status, due_at, batch_id) values ($1, $2, $3, 'Trip', $4, 'USD', 'due', '2027-03-31', $5)`, [fee, inst, party, PRICE.toString(), batch]);
    await accounts.provisionMember(party);
    const wallet = await accounts.memberAccount(party, 'wallet', 'USD');
    const partner = await accounts.systemAccount('partner_settlement', 'USD');
    let moves = 0;
    /** Into the purse, or out of it when negative. */
    const move = (amount: bigint) => ledger.post({ idempotencyKey: `t2103:${fee}:${(moves += 1)}`, kind: 'load', postings: [{ accountId: partner, currency: 'USD', amountMinor: amount }, { accountId: wallet, currency: 'USD', amountMinor: -amount }] });
    await move(PRICE);
    const read = async () => ({
      fee: (await owner.query<{ status: string }>('select status from org.fee_item where id = $1', [fee])).rows[0]!.status,
      transfers: (await owner.query<{ state: string; failure_code: string | null }>('select state, failure_code from ops.transfer where from_party_id = $1 order by idempotency_key', [party])).rows.map((x) => (x.failure_code ? `${x.state}:${x.failure_code}` : x.state)),
      journals: (await owner.query('select 1 from ledger.journal where idempotency_key = $1', [feeKey(fee)])).rows.length,
      events: (await owner.query(`select 1 from ops.outbox where type = 'collection.paid' and aggregate_id = $1`, [fee])).rows.length,
      markers: (await owner.query('select 1 from org.fee_us_collect where fee_item_id = $1', [fee])).rows.length,
      purse: -(await ledger.balance(wallet, 'USD')),
    });
    const pay = (db: Database, now: Date = NOW) => purseOn(db).collections.pay(party, fee, now);
    const collect = (db: Database) => usOn(db).collect(inst, batch, { funders: [{ feeItemId: fee, name: 'Payer', email: 't2103@example.test', mobile: '+14155550100' }] }, party, NOW);
    return { party, fee, move, read, pay, collect };
  }
  const PAID = { fee: 'paid', transfers: ['settled'], journals: 1, events: 1, markers: 0, purse: 0n };

  /** Both run at once: the first parked until the second is seen waiting for a lock the first holds. */
  async function overlapped<A, B>(one: (db: Database) => Promise<A>, two: (db: Database) => Promise<B>, on: { park: Park; like: string }): Promise<[unknown, unknown]> {
    const names = roundNames('t2103', 'first', 'second');
    const a = one(side(appDb, names.first, on.park));
    const settled = [quiet<unknown>(a)];
    try {
      await reached(on.park.entered, a, 'the lock');
      settled.push(quiet<unknown>(two(side(appDb, names.second))));
      await waitForLockWait(owner, { like: `%${on.like}%`, waiter: names.second, holder: names.first });
    } finally {
      on.park.release();
      await Promise.all(settled);
    }
    return (await Promise.all(settled)) as [unknown, unknown];
  }

  it('a purse payment holding the fee\'s row makes the collection wait: one journal, and the collection is refused with no marker', async () => {
    const r = await round();
    const [paid, collected] = await overlapped(r.pay, r.collect, { park: at(FEE_ROW), like: FEE_ROWS });
    expect(paid).toMatchObject({ receiptNumber: expect.any(String) });
    expect(collected).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await r.read()).toEqual(PAID);
  });

  it('a collection holding the fee\'s row makes the purse payment wait: one marker, no journal, the transfer failed', async () => {
    const r = await round();
    const [collected, paid] = await overlapped(r.collect, r.pay, { park: at(FEE_ROWS), like: FEE_ROW });
    expect(collected).toMatchObject({ items: [{ feeItemId: r.fee, status: 'collecting' }] });
    expect(paid).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', message: 'This fee is collected through its payment page' });
    expect(await r.read()).toEqual({ fee: 'due', transfers: ['failed:IDEMPOTENCY_CONFLICT'], journals: 0, events: 0, markers: 1, purse: PRICE });
  });

  it.each([
    ['the journal', () => ({ park: at(FEE_ROW), like: 'pg_advisory_xact_lock' })],
    // The second finds the journal there, and waits for the transfer's row to do the bookkeeping.
    ['the bookkeeping', () => ({ park: park((sql) => sql.includes(`set status = 'paid'`)), like: TRANSFER_ROW })],
  ] as const)('two payments of one fee at once, the first parked at %s: one journal, one settled transfer, one event, one receipt', async (_where, on) => {
    const r = await round();
    const [a, b] = await overlapped(r.pay, r.pay, on());
    expect(a).toMatchObject({ receiptNumber: expect.any(String) });
    expect(b).toEqual(a);
    expect(await r.read()).toEqual(PAID);
  });

  /** A payment refused for money that left after its check, held where it is about to end its attempt. The money is back afterwards. */
  async function refused(r: Awaited<ReturnType<typeof round>>, name: string, ...parks: Park[]) {
    const app = purseOn(side(appDb, name, ...parks));
    const find = app.accounts.institutionAccount.bind(app.accounts);
    app.accounts.institutionAccount = async (id, currency) => {
      await r.move(-1n);
      return find(id, currency);
    };
    let release!: () => void;
    const gate = new Promise<void>((x) => (release = x));
    let enter!: () => void;
    const entered = new Promise<void>((x) => (enter = x));
    const apply = app.transfers.apply.bind(app.transfers);
    app.transfers.apply = async (id, event, when, extra) => {
      if (event === 'fail') {
        enter();
        await gate;
      }
      return apply(id, event, when, extra);
    };
    const answer = quiet(app.collections.pay(r.party, r.fee, NOW));
    await reached(entered, answer, 'it ended its attempt');
    await r.move(1n);
    return { answer, release };
  }

  it('a refusal waits for the posting that holds its attempt\'s row, then leaves it and answers the receipt', async () => {
    const r = await round();
    const names = roundNames('t2103', 'refused', 'posting');
    const one = await refused(r, names.refused);
    const held = at(FEE_ROW);
    let posting: Promise<unknown> | undefined;
    try {
      const a = r.pay(side(appDb, names.posting, held));
      posting = quiet(a);
      await reached(held.entered, a, 'the lock');
      one.release();
      await waitForLockWait(owner, { like: `%${TRANSFER_ROW}%`, waiter: names.refused, holder: names.posting });
    } finally {
      one.release();
      held.release();
      await Promise.all([one.answer, posting]);
    }
    expect(await posting).toMatchObject({ receiptNumber: expect.any(String) });
    expect(await one.answer).toEqual(await posting);
    expect(await r.read()).toEqual(PAID);
  });

  it('a posting waits for the refusal that holds its attempt\'s row, then finds it ended and posts nothing', async () => {
    const r = await round();
    const names = roundNames('t2103', 'refused', 'posting');
    const ending = recordsFailed();
    const one = await refused(r, names.refused, ending);
    let posting: Promise<unknown> | undefined;
    try {
      one.release();
      await reached(ending.entered, one.answer, 'it recorded the end');
      posting = quiet(r.pay(side(appDb, names.posting)));
      await waitForLockWait(owner, { like: `%${TRANSFER_ROW}%`, waiter: names.posting, holder: names.refused });
    } finally {
      one.release();
      ending.release();
      await Promise.all([one.answer, posting]);
    }
    expect(await one.answer).toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
    expect(await posting).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await r.read()).toEqual({ fee: 'due', transfers: ['failed:INSUFFICIENT_FUNDS'], journals: 0, events: 0, markers: 0, purse: PRICE });
  });

  it('a payment and a collection begun together, over and over: exactly one goes on, and neither waits for ever', async () => {
    for (let i = 0; i < 6; i += 1) {
      const r = await round();
      const [paid, collected] = await Promise.all([quiet(r.pay(side(appDb, `t2103-pay-${i}`))), quiet(r.collect(side(appDb, `t2103-us-${i}`)))]);
      const refusals = [paid, collected].filter((x) => x instanceof Error);
      expect(refusals).toHaveLength(1);
      expect(refusals[0]).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      const end = await r.read();
      expect(end.journals + end.markers).toBe(1);
      expect(end.purse).toBe(end.journals === 1 ? 0n : PRICE);
    }
  });

  /** The sweep's and its payments' time: long past, so the sweep takes up no row of any other test on this database. */
  const THEN = new Date('2001-01-01T09:00:00Z');
  const sweep = (db: Database) => purseOn(db).collections.finishStopped(new Date(THEN.getTime() + 5 * 60_000));
  /** Failed transfers that a journal names: none, ever. */
  const journalsUnderFailed = async (party: string) => (await owner.query(`select 1 from ledger.journal j join ops.transfer t on t.id = j.transfer_id where t.from_party_id = $1 and t.state = 'failed'`, [party])).rows.length;

  it('the sweep waits for the posting that holds the transfer\'s row, then leaves it: the fee is paid once', async () => {
    const r = await round();
    const [paid, swept] = await overlapped((db) => r.pay(db, THEN), sweep, { park: at(FEE_ROW), like: TRANSFER_ROW });
    expect(paid).toMatchObject({ receiptNumber: expect.any(String) });
    expect(swept).toEqual({ paid: 0, stopped: 0, errors: {} });
    expect(await r.read()).toEqual(PAID);
    expect(await journalsUnderFailed(r.party)).toBe(0);
  });

  it('a posting waits for the sweep that holds the transfer\'s row, then finds it ended: 409 and nothing posted', async () => {
    const r = await round();
    const names = roundNames('t2104', 'sweep', 'posting');
    let release!: () => void;
    const gate = new Promise<void>((x) => (release = x));
    let enter!: () => void;
    const entered = new Promise<void>((x) => (enter = x));
    // The payment, held after its transfer is submitted and before its posting.
    const app = purseOn(side(appDb, names.posting));
    const find = app.accounts.institutionAccount.bind(app.accounts);
    app.accounts.institutionAccount = async (id, currency) => {
      enter();
      await gate;
      return find(id, currency);
    };
    const paying = quiet(app.collections.pay(r.party, r.fee, THEN));
    const ending = recordsFailed();
    let swept: Promise<unknown> | undefined;
    try {
      await reached(entered, paying, 'its posting');
      const s = sweep(side(appDb, names.sweep, ending));
      swept = quiet(s);
      await reached(ending.entered, s, 'it recorded the end');
      release();
      await waitForLockWait(owner, { like: `%${TRANSFER_ROW}%`, waiter: names.posting, holder: names.sweep });
    } finally {
      release();
      ending.release();
      await Promise.all([paying, swept]);
    }
    expect(await swept).toEqual({ paid: 0, stopped: 1, errors: {} });
    expect(await paying).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await r.read()).toEqual({ fee: 'due', transfers: ['failed:PAYMENT_STOPPED'], journals: 0, events: 0, markers: 0, purse: PRICE });
    expect(await journalsUnderFailed(r.party)).toBe(0);
  });
});
