// T-2012 on real Postgres (TST-LED-001, REQ-LED-001, REQ-FX-001, REQ-MKT-001, REQ-INS-006): a conversion, an add-on order and a fee take money only while
// the purse holds it. Two takers of the last of one purse, on two connections as `club_app`: one takes it, the other ends as refused, and the purse is never
// below zero at any posting. PGlite is one connection and cannot overlap them. The first is parked right after the purse's `wallet:{id}` lock was granted
// until the second is seen waiting for that lock (bounded, never slept for); then both run on. The same for one key asked twice, for a shortage against
// the close of the conversion's key and against the sweep, and for seven takers at once with none parked.
// Runs only when TEST_PG_URL (owner: seeds, the wait, the reads) and TEST_PG_URL_APP (`club_app`: the services under test) both name a
// migrated Postgres 16. Every party, key and catalogue item is random per run.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Secret, uuidv7 } from '@zuz/domain';
import { fixedClock, type AdvanceableClock, type CardIssuingPort, type CardIssuingSimulator } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import type { Database, QueryResult, SqlClient } from '../db.ts';
import { feeKey } from '../institutions/collections.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { dispatch } from '../server.ts';
import { roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';

const ownerUrl = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = ownerUrl && appUrl ? describe : describe.skip;
const NOW = new Date();
const RUN = `t2012-${randomBytes(6).toString('hex')}`;
const SKU = `esim:airalo:${RUN}`;
/** What every taker here takes: ten dollars. */
const PRICE = 1_000n;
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
/** The advisory lock of a purse, in the transaction of a posting. */
const purseLock = (): Park => park((_sql, params) => String(params?.[0]).startsWith('wallet:'));
/** The lock of a transfer's row, in the transaction of a step of it. */
const ROW_LOCK = 'from ops.transfer where id = $1 for update';
const rowLock = (): Park => park((sql) => sql.includes(ROW_LOCK));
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
const reached = (p: Park, by: Promise<unknown>, what: string) => Promise.race([p.entered, by.then(() => { throw new Error(`it ended before ${what}`); })]);

run('a conversion, an order and a fee take only money that is there, on real Postgres', { timeout: TEST_MS }, () => {
  let owner: PgDatabase;
  let appDb: PgDatabase;
  let host: SimulatorHost;
  let seed: App;
  let appOn: (db: Database) => App;
  const inst = uuidv7();
  const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });

  beforeAll(async () => {
    owner = createPgDatabase(ownerUrl!, { max: 4 });
    appDb = createPgDatabase(appUrl!, { max: 16, statementTimeoutMs: 20_000 });
    expect((await appDb.query<{ u: string }>('select current_user as u')).rows[0]!.u).toBe('club_app');
    host = new SimulatorHost(fixedClock(NOW.toISOString()) as AdvanceableClock);
    freshSimulatorIds([host]);
    const common = { registry: host.registry, market: 'IL' as const, signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, pii, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'fx.enabled': true, 'p2p.enabled': true, 'card.virtual': true, 'institutions.money': true, 'esim.airalo': true }) };
    appOn = (db) => {
      const app = createApp({ ...common, db, identity: new PostgresIdentityRepository(db, pii) });
      // A card's answer waits here for a parked lock, longer than its decision budget.
      (app.services.jit as unknown as { budgetMs: number }).budgetMs = 30_000;
      return app;
    };
    seed = appOn(owner);
    await seed.services.rates.publishFromPort('USD/ILS', 3_710_000n, NOW);
    await owner.query(`insert into addons.catalogue_item (sku, kind, provider, vendor_sku, title, attributes, cost_minor, price_minor, currency, synced_at) values ($1, 'esim', 'airalo', $1, 'Israel 5 GB', '{}', 800, $2, 'USD', now())`, [SKU, PRICE.toString()]);
    await owner.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [inst]);
  }, 90_000);
  afterAll(async () => {
    await owner.close();
    await appDb.close();
  });

  type Taker = 'conversion' | 'order' | 'fee' | 'card' | 'transfer';
  let keys = 0;
  const newKey = () => `${RUN}-${(keys += 1)}`;

  async function member(): Promise<string> {
    const party = uuidv7();
    await new PostgresIdentityRepository(owner, pii).createUser({ partyId: party, phone: `+9725${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`, status: 'active', roles: [], createdAt: NOW.toISOString() });
    const s = await seed.services.kyc.start(party, 'T2', `kyc-${party}`, NOW);
    await dispatch(seed, { method: 'POST', url: '/v1/hooks/kyc', headers: { 'x-sim-signature': 'sim' }, rawBody: JSON.stringify({ eventId: `evt-${party}`, sessionId: s.sessionId, status: 'approved' }), now: NOW });
    return party;
  }

  const journalsOf = async (...names: string[]) => (await owner.query<{ k: string }>('select idempotency_key as k from ledger.journal where idempotency_key = any($1::text[]) order by id', [names])).rows.map((r) => names.indexOf(r.k));
  const conversionEnd = async (key: string) => {
    const t = await seed.services.transfers.byKey(key);
    return {
      code: t?.failureCode,
      states: t ? (await seed.services.transfers.history(t.id)).map((h) => h.to) : [],
      // By place: the reserve, the settle, the return.
      journals: await journalsOf(`${key}:reserve`, `${key}:settle`, `${key}:unreserve`),
      asked: t ? (await owner.query('select 1 from ops.fx_hedge_attempt where transfer_id = $1', [t.id])).rows.length : 0,
    };
  };
  const SETTLED = { code: undefined, states: ['created', 'submitted', 'settled'], journals: [0, 1], asked: 1 };
  const NOT_FUNDED = { code: 'INSUFFICIENT_FUNDS', states: ['created', 'submitted', 'failed'], journals: [], asked: 0 };

  /** A member whose dollar purse holds exactly `minor`, and what each taker needs. */
  async function purse(minor: bigint) {
    const { accounts, ledger, fx } = seed.services;
    const [party, other] = [await member(), await member()];
    const wallet = await accounts.memberAccount(party, 'wallet', 'USD');
    const partner = await accounts.systemAccount('partner_settlement', 'USD');
    /** Into the purse, or out of it when negative. */
    const move = (amount: bigint) => ledger.post({ idempotencyKey: newKey(), kind: 'load', postings: [{ accountId: partner, currency: 'USD', amountMinor: amount }, { accountId: wallet, currency: 'USD', amountMinor: -amount }] });
    await move(minor);
    const cardId = (await owner.query<{ id: string }>('select processor_card_id as id from cards.card where party_id = $1', [party])).rows[0]!.id;

    /** Readied before the race. `go` answers as the member is answered; `end` is what stands afterwards. */
    const ready = async (what: Taker): Promise<{ key: string; go: (db: Database) => Promise<unknown>; end: () => Promise<unknown>; took: unknown; refused: unknown }> => {
      const key = newKey();
      switch (what) {
        case 'conversion': {
          const q = await fx.quote(party, { from: { minor: PRICE.toString(), currency: 'USD' }, to: 'ILS' }, `${key}-q`, NOW);
          return { key, go: (db) => appOn(db).services.fx.convert(party, { quoteId: q.quoteId }, key, NOW), end: () => conversionEnd(key), took: SETTLED, refused: NOT_FUNDED };
        }
        case 'order': {
          const end = async () => {
            const o = (await seed.services.orders.byKey(key))!;
            const events = await owner.query<{ to_state: string }>('select to_state from addons.addon_order_event where order_id = $1 order by id', [o.id]);
            return { code: o.failureCode, states: events.rows.map((e) => e.to_state), journals: await journalsOf(`addon:${o.id}:charge`, `addon:${o.id}:refund`) };
          };
          return { key, go: (db) => appOn(db).services.orders.create({ idempotencyKey: key, memberPartyId: party, sku: SKU }, NOW), end, took: { code: undefined, states: ['created', 'charged'], journals: [0] }, refused: { code: 'INSUFFICIENT_FUNDS', states: ['created', 'failed', 'refunded'], journals: [] } };
        }
        case 'fee': {
          const fee = uuidv7();
          await owner.query(`insert into org.fee_item (id, institution_id, member_party_id, description, amount_minor, currency, status, due_at) values ($1, $2, $3, 'Trip', $4, 'USD', 'due', '2027-03-31')`, [fee, inst, party, PRICE.toString()]);
          const end = async () => ({
            fee: (await owner.query<{ status: string }>('select status from org.fee_item where id = $1', [fee])).rows[0]!.status,
            transfer: (await seed.services.transfers.byKey(feeKey(fee)))?.state,
            journals: await journalsOf(feeKey(fee)),
          });
          return { key: feeKey(fee), go: (db) => appOn(db).services.collections.pay(party, fee, NOW), end, took: { fee: 'paid', transfer: 'settled', journals: [0] }, refused: { fee: 'due', transfer: 'submitted', journals: [] } };
        }
        case 'transfer':
          return { key, go: (db) => appOn(db).services.p2p.send(party, { toPartyId: other, amount: { minor: PRICE.toString(), currency: 'USD' } }, key, NOW), end: async () => (await seed.services.transfers.byKey(key))!.state, took: 'settled', refused: 'failed' };
        case 'card': {
          const signed = (host.registry.resolve<CardIssuingPort>('card-issuing', 'IL') as CardIssuingSimulator).authorize(cardId, { amount: { minor: PRICE, currency: 'USD' }, merchant: { name: 'Book Store', mcc: '5942', country: 'US' }, channel: 'pos' });
          let approved: unknown;
          const go = async (db: Database) => {
            const { decision } = (await appOn(db).services.jit.handle(signed.headers, signed.rawBody, NOW)).outcome!;
            approved = decision.approve;
            if (!decision.approve) throw Object.assign(new Error('declined'), { code: decision.reason });
            return decision;
          };
          return { key, go, end: async () => approved, took: true, refused: false };
        }
      }
    };
    const balance = async () => -(await ledger.balance(wallet, 'USD'));
    /** The least the purse held after any posting: its lock makes the order of its postings the order of its balances. */
    const least = async () => -BigInt((await owner.query<{ m: string }>('select max(s)::text as m from (select sum(amount_minor) over (order by id) as s from ledger.posting where account_id = $1) x', [wallet])).rows[0]!.m);
    return { party, move, ready, balance, least };
  }

  const ON_PURSE = { park: purseLock, like: '%pg_advisory_xact_lock%', event: 'advisory' };
  const ON_ROW = { park: rowLock, like: `%${ROW_LOCK}%` };
  /** Both run at once: the first parked with a lock, the purse's unless said, until the second is seen waiting for it. */
  async function overlapped(one: (db: Database) => Promise<unknown>, two: (db: Database) => Promise<unknown>, on: { park: () => Park; like: string; event?: string } = ON_PURSE): Promise<[unknown, unknown]> {
    const names = roundNames('t2012', 'first', 'second');
    const p = on.park();
    const a = one(side(appDb, names.first, p));
    const settled = [quiet(a)];
    try {
      await reached(p, a, 'the lock');
      settled.push(quiet(two(side(appDb, names.second))));
      await waitForLockWait(owner, { like: on.like, waiter: names.second, holder: names.first, ...(on.event ? { event: on.event } : {}) });
    } finally {
      p.release();
      await Promise.all(settled);
    }
    return (await Promise.all(settled)) as [unknown, unknown];
  }

  const RACES: readonly [Taker, Taker][] = [
    ['conversion', 'conversion'],
    ['conversion', 'card'],
    ['card', 'conversion'],
    ['conversion', 'transfer'],
    ['transfer', 'conversion'],
    ['order', 'order'],
    ['order', 'conversion'],
    ['conversion', 'order'],
    ['fee', 'transfer'],
    ['transfer', 'fee'],
  ];
  it.each(RACES)('a %s holding the lock of the purse makes a %s wait; the first takes the money, the second is told there is not enough', async (first, second) => {
    const p = await purse(PRICE);
    const [one, two] = [await p.ready(first), await p.ready(second)];
    const [a, b] = await overlapped(one.go, two.go);
    expect(a).not.toBeInstanceOf(Error);
    expect(b).toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
    expect([await one.end(), await two.end()]).toEqual([one.took, two.refused]);
    expect([await p.balance(), await p.least()]).toEqual([0n, 0n]);
  });

  it.each(['conversion', 'order', 'fee'] as const)('the same %s asked twice at once: one journal, and both are answered with it', async (what) => {
    const p = await purse(PRICE);
    const { go, end, took } = await p.ready(what);
    const [a, b] = await overlapped(go, go);
    expect(a).not.toBeInstanceOf(Error);
    expect(b).toEqual(a);
    expect(await end()).toEqual(took);
    expect([await p.balance(), await p.least()]).toEqual([0n, 0n]);
  });

  it('the same fee asked twice before either submits its transfer: one journal, and both are answered with its receipt', async () => {
    const p = await purse(PRICE);
    const { go, end, took } = await p.ready('fee');
    // Both have read the transfer as `created`: the first holds its row, and the second waits for it to submit it too.
    const [a, b] = await overlapped(go, go, ON_ROW);
    expect(a).toMatchObject({ receiptNumber: expect.any(String) });
    expect(b).toEqual(a);
    expect(await end()).toEqual(took);
    expect([await p.balance(), await p.least()]).toEqual([0n, 0n]);
  });

  /** A conversion submitted with the money there, whose purse is empty when it is asked for again. */
  async function drained() {
    const p = await purse(PRICE);
    const c = await p.ready('conversion');
    const app = appOn(appDb);
    app.services.ledger.postNoOverdraft = () => Promise.reject(new Error('stopped'));
    const q = (await owner.query<{ id: string }>('select id from ops.fx_quote where party_id = $1', [p.party])).rows[0]!.id;
    await expect(app.services.fx.convert(p.party, { quoteId: q }, c.key, NOW)).rejects.toThrow('stopped');
    await p.move(-PRICE);
    const transfer = (await seed.services.transfers.byKey(c.key))!;
    expect(transfer.state).toBe('submitted');
    /** The step the sweep ends a stale conversion with. */
    const sweep = (db: Database) => {
      const fx = appOn(db).services.fx as unknown as { close(t: unknown, code: string, reason: string, now: Date, refused: 0): Promise<{ failureCode?: string }> };
      return fx.close(transfer, 'QUOTE_EXPIRED', 'stale conversion: its quote expired', NOW, 0);
    };
    return { ...p, ...c, sweep, closeKey: (db: Database) => appOn(db).services.fx.closeKey(p.party, c.key, NOW) };
  }

  it.each(['shortage', 'sweep'] as const)('a shortage and the sweep of one conversion, the %s first with the row: the other waits for it, and there is one end', async (first) => {
    const c = await drained();
    const names = roundNames('t2012', 'shortage', 'sweep');
    const failing = recordsFailed();
    const other = first === 'shortage' ? 'sweep' : 'shortage';
    const run = { shortage: c.go, sweep: c.sweep };
    const a = run[first](side(appDb, names[first], failing));
    const answers = { [first]: quiet(a) } as Record<'shortage' | 'sweep', Promise<unknown>>;
    try {
      await reached(failing, a, 'it recorded the end');
      answers[other] = quiet(run[other](side(appDb, names[other])));
      await waitForLockWait(owner, { like: '%from ops.transfer where id = $1 for update%', waiter: names[other], holder: names[first] });
    } finally {
      failing.release();
      await Promise.all(Object.values(answers));
    }
    const code = first === 'shortage' ? 'INSUFFICIENT_FUNDS' : 'QUOTE_EXPIRED';
    expect(await answers.shortage).toMatchObject({ code });
    expect(await answers.sweep).toMatchObject({ state: 'failed', failureCode: code });
    expect(await c.end()).toEqual({ ...NOT_FUNDED, code });
    expect([await c.balance(), await c.least()]).toEqual([0n, 0n]);
  });

  it('a shortage while the close of its key is on the way: the close waits for nothing, and there is one end', async () => {
    const c = await drained();
    // The shortage has the row; the close reads the conversion as it was.
    const failing = recordsFailed();
    const a = c.go(side(appDb, 't2012-short', failing));
    const refused = quiet(a);
    try {
      await reached(failing, a, 'it recorded the end');
      expect(await c.closeKey(side(appDb, 't2012-close'))).toEqual({ closed: false });
    } finally {
      failing.release();
      await refused;
    }
    expect(await refused).toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
    expect(await c.closeKey(appDb)).toEqual({ closed: true });
    expect(await c.end()).toEqual(NOT_FUNDED);
  });

  it('a close that has the lock of the key does not hold up the shortage, and reads its end', async () => {
    const c = await drained();
    const locked = park((sql) => sql.includes('fx-claim:'));
    const closing = c.closeKey(side(appDb, 't2012-close', locked));
    try {
      await reached(locked, closing, 'the lock of the key');
      // The answer of a conversion that is there comes after the claim of its quote, which takes that lock: here the reserve alone is asked for.
      const app = appOn(side(appDb, 't2012-short'));
      const t = (await seed.services.transfers.byKey(c.key))!;
      const fx = app.services.fx as unknown as { reserve(party: string, from: unknown, t: unknown, key: string, now: Date): Promise<void> };
      expect(await quiet(fx.reserve(c.party, t.amount, t, c.key, NOW))).toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
    } finally {
      locked.release();
      await quiet(closing);
    }
    expect(await closing).toEqual({ closed: true });
    expect(await c.end()).toEqual(NOT_FUNDED);
  });

  it('seven takers at once of a purse that holds three: three take, four are refused, and none waits for ever', async () => {
    for (let i = 0; i < 4; i += 1) {
      const p = await purse(3n * PRICE);
      const takers: { go: (db: Database) => Promise<unknown> }[] = [];
      for (const what of ['conversion', 'order', 'fee', 'card', 'transfer', 'conversion', 'order'] as const) takers.push(await p.ready(what));
      const answers = await Promise.all(takers.map((t, n) => quiet(t.go(side(appDb, `t2012-any-${n}`)))));
      const refused = answers.filter((x) => x instanceof Error);
      expect(refused.map((x) => (x as { code?: string }).code)).toEqual(Array(4).fill('INSUFFICIENT_FUNDS'));
      expect([await p.balance(), await p.least()]).toEqual([0n, 0n]);
    }
  });
});
