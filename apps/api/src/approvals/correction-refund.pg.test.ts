// T-2013 on real Postgres (TST-LED-001, REQ-LED-001, REQ-WAL-005): the execution of a ledger correction of a load and a refund of that load, on two
// connections as `club_app`, take turns on the load's row. One side is parked right after it locked that row until the other is seen waiting for it
// (bounded, never slept for); then both run on. PGlite is one connection and cannot overlap them. A load ends corrected or refunded, never both.
// Runs only when TEST_PG_URL (owner: seeds, the wait, the reads) and TEST_PG_URL_APP (`club_app`: the services under test) both name a
// migrated Postgres 16. Every party and key is random per run.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, Secret, uuidv7 } from '@zuz/domain';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { AuditService } from '../audit/service.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import type { Database, QueryResult, SqlClient } from '../db.ts';
import { PostgresLedger } from '../ledger/post.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';
import { settleKey } from '../transfers/journal-keys.ts';
import { closedKey, closedRefundKey } from '../wallet/load-closed.ts';
import { refundKey } from '../wallet/load-refunds.ts';
import { runLoad } from '../wallet/loads.ts';
import { LedgerCorrections } from './ledger-correction.ts';
import { ApprovalService, type Approver } from './service.ts';

const ownerUrl = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = ownerUrl && appUrl ? describe : describe.skip;
const NOW = new Date('2026-12-10T09:00:00Z');
/** Above the waits of a test and its seeding. */
const TEST_MS = 60_000;
const rnd = () => randomBytes(6).toString('hex');
const finance = (): Approver => ({ partyId: uuidv7(), role: 'finance' });

type Match = (sql: string, params?: readonly unknown[]) => boolean;
/** Parks right after the first statement that matches was answered, until `release`. */
function park(match: Match) {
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
/** The pool as one side sees it: each transaction carries its name, and a lock that is not granted in time is an error. */
const side = (base: Database, name: string, after?: (sql: string, params?: readonly unknown[]) => Promise<void>): Database => ({
  query: (t, p) => base.query(t, p),
  transaction: <T,>(fn: (tx: SqlClient) => Promise<T>): Promise<T> =>
    base.transaction(async (raw) => {
      await raw.query(`set local lock_timeout = '15s'`);
      await tagTransaction(raw, name);
      return fn({
        query: async <R,>(t: string, p?: readonly unknown[]): Promise<QueryResult<R>> => {
          const r = await raw.query<R>(t, p);
          await after?.(t, p);
          return r;
        },
      });
    }),
});
const FOR_UPDATE = /from ops\.transfer where id = \$1 for update/;
const ON_ROW = '%from ops.transfer where id = $1 for update%';
const ON_WALLET = '%pg_advisory_xact_lock(hashtextextended($1, 0))%';
const stopped = new Error('the process stopped');

run('TST-LED-001: a correction and a refund of the load take turns on real Postgres (T-2013)', { timeout: TEST_MS }, () => {
  let owner: PgDatabase;
  let appDb: PgDatabase;
  let host: SimulatorHost;
  let seed: App;
  let appOn: (db: Database) => App;
  const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });

  beforeAll(async () => {
    owner = createPgDatabase(ownerUrl!, { max: 4 });
    appDb = createPgDatabase(appUrl!, { max: 12, statementTimeoutMs: 20_000 });
    expect((await appDb.query<{ u: string }>('select current_user as u')).rows[0]!.u).toBe('club_app');
    host = new SimulatorHost();
    freshSimulatorIds([host]);
    const common = { registry: host.registry, market: 'IL' as const, signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, pii, flags: new StaticFlags(undefined, { 'wallet.enabled': true }) };
    appOn = (db) => createApp({ ...common, db, identity: new PostgresIdentityRepository(db, pii) });
    seed = appOn(owner);
  }, 90_000);
  afterAll(async () => { await owner.close(); await appDb.close(); });

  async function member() {
    const party = uuidv7();
    await new PostgresIdentityRepository(owner, pii).createUser({ partyId: party, phone: `+9725${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`, status: 'active', roles: [], createdAt: NOW.toISOString() });
    const quiet = <T,>(p: Promise<T>): Promise<T> => (p.catch(() => undefined), p);
    const close = (db: Database) => quiet(appOn(db).services.closure.close(party, NOW));
    const input = (minor: bigint) => ({ payerPartyId: party, memberPartyId: party, method: 'card' as const, amount: money(minor, 'ILS'), paymentMethodId: 'pm_ok' });
    const load = async (minor: bigint) => {
      const { transfer } = await runLoad(seed.services.loads, input(minor), `t2013-load-${rnd()}`, NOW);
      return { id: transfer.id, minor, refund: refundKey(party, transfer.id), vendor: (await seed.services.loads.vendorLoadOf(transfer.id))!, journal: settleKey(transfer.idempotencyKey) };
    };
    /** The balance of the member's wallet and pending together, credit-normal. */
    const purse = async () => (await owner.query<{ type: string; n: string }>(`select a.type::text as type, (-b.balance_minor)::text as n from ledger.account a join ops.account_balance b on b.account_id = a.id where a.owner_party_id = $1 and b.balance_minor <> 0`, [party])).rows;
    return { party, close, input, load, purse };
  }
  type Load = Pick<Awaited<ReturnType<Awaited<ReturnType<typeof member>>['load']>>, 'id' | 'refund' | 'vendor' | 'journal'>;

  /** The execution of a correction of the load's journal that both approvers have approved and nobody has executed. */
  async function approved(l: Load) {
    const journalId = (await owner.query<{ id: string }>('select id from ledger.journal where idempotency_key = $1', [l.journal])).rows[0]!.id;
    const approvals = new ApprovalService(owner);
    const { id } = await approvals.request({ kind: 'ledger_correction', subject: `ledger-correction:t2013-${rnd()}`, scope: 'platform', requestedBy: finance(), payload: { journalId, reason: 'booked twice' } }, NOW);
    for (let i = 0; i < 2; i += 1) await approvals.decide(id, finance(), 'approve', NOW, { expectedKind: 'ledger_correction' });
    return (db: Database) => {
      const c = new LedgerCorrections(db, new ApprovalService(db), new PostgresLedger(db), new AuditService(db)).approve(id, finance(), NOW);
      c.catch(() => undefined);
      return c;
    };
  }
  /** What stands for the load: its journal corrected, its refund's state, how often the provider refunded it, and what its journals and its refund's leave on each account. */
  async function ending(l: Load) {
    const corrected = (await owner.query('select 1 from ledger.journal c join ledger.journal j on j.id = c.reverses_id where j.idempotency_key = $1', [l.journal])).rows.length;
    const refund = await seed.services.transfers.byKey(l.refund);
    const left = (await owner.query<{ type: string; n: string }>(
      `select a.type::text as type, sum(p.amount_minor)::text as n from ledger.posting p join ledger.journal j on j.id = p.journal_id join ledger.account a on a.id = p.account_id
        where j.transfer_id = any($1::uuid[]) group by a.id, a.type having sum(p.amount_minor) <> 0`, [[l.id, ...(refund ? [refund.id] : [])]])).rows;
    return { corrected, refund: refund?.state, asked: host.simulators.funding.refundCount(l.vendor), left };
  }
  const REFUNDED = { corrected: 0, refund: 'settled', asked: 1, left: [] };
  const CORRECTED = { corrected: 1, refund: undefined, asked: 0, left: [] };
  const refusedWith = (words: string) => ({ status: 'rejected', reason: { code: 'IDEMPOTENCY_CONFLICT', message: expect.stringContaining(words) as unknown } });

  /** `first` holds the row of the load after its lock, the `nth` it takes; `second` is seen waiting for it; then both run on. */
  async function turns<A, B>(loadId: string, first: (db: Database) => Promise<A>, second: (db: Database) => Promise<B>, nth = 1, like = ON_ROW): Promise<[PromiseSettledResult<A>, PromiseSettledResult<B>]> {
    const names = roundNames('t2013', 'first', 'second');
    let taken = 0;
    const p = park((sql, params) => FOR_UPDATE.test(sql) && params?.[0] === loadId && (taken += 1) === nth);
    const one = first(side(appDb, names.first, p.after));
    one.catch(() => undefined);
    let two: Promise<B> | undefined;
    try {
      await Promise.race([p.entered, one.then(() => { throw new Error('answered before it had the row of the load'); })]);
      two = second(side(appDb, names.second));
      two.catch(() => undefined);
      await waitForLockWait(owner, { like, waiter: names.second, holder: names.first });
    } finally {
      p.release();
      await Promise.allSettled([one, two]);
    }
    return Promise.allSettled([one, two]);
  }

  it('the create of the refund has the row and the correction waits: it is refused, and the load is refunded', async () => {
    const m = await member();
    const l = await m.load(80_000n);
    const [closed, correction] = await turns(l.id, m.close, await approved(l));
    expect(closed).toMatchObject({ status: 'fulfilled', value: { state: 'closed', refunds: [{ state: 'settled' }] } });
    expect(correction).toMatchObject(refusedWith('A refund of this load'));
    expect(await ending(l)).toEqual(REFUNDED);
    expect(await m.purse()).toEqual([]);
  });

  it('the correction has the row and the create of the refund waits: no refund is made and the provider is not asked; the next load is refunded', async () => {
    const m = await member();
    const older = await m.load(30_000n);
    const l = await m.load(80_000n);
    const [correction, closed] = await turns(l.id, await approved(l), m.close);
    expect(correction.status).toBe('fulfilled');
    expect(closed).toMatchObject({ status: 'fulfilled', value: { state: 'closed', refunds: [{ amount: { minor: '30000' }, state: 'settled' }] } });
    expect(await ending(l)).toEqual(CORRECTED);
    expect(await ending(older)).toEqual(REFUNDED);
    expect(await m.purse()).toEqual([]);
  });

  it.each(['submit', 'correction'] as const)('the submit of a refund and the correction, the %s with the row first: the refund was created before both, so the correction is refused and the load is refunded', async (first) => {
    const m = await member();
    const l = await m.load(80_000n);
    const correct = await approved(l);
    await seed.services.transfers.create({ idempotencyKey: l.refund, kind: 'refund', fromPartyId: m.party, amount: money(80_000n, 'ILS') }, NOW);
    // A correction that takes from the wallet holds its lock (T-2150), so the closure behind it waits there, before it reaches the row.
    const [closed, correction] = first === 'submit' ? await turns(l.id, m.close, correct) : (await turns(l.id, correct, m.close, 1, ON_WALLET)).reverse();
    expect(closed).toMatchObject({ status: 'fulfilled', value: { state: 'closed' } });
    expect(correction).toMatchObject(refusedWith('A refund of this load'));
    expect(await ending(l)).toEqual(REFUNDED);
    expect(await m.purse()).toEqual([]);
  });

  /** A load paid after its member closed, refused up to its suspense booking: `refuse` goes on with its refund. */
  async function refusedLoad() {
    const m = await member();
    const { loads } = seed.services;
    const key = `t2013-late-${rnd()}`;
    const t = await loads.submit(await loads.begin(m.input(80_000n), key, NOW), NOW);
    const vendor = await loads.pull(m.input(80_000n), key);
    await loads.link(t, vendor);
    expect((await m.close(owner)).state).toBe('closed');
    const refuse = (db: Database) => {
      const r = appOn(db).services.loads.applyVendorLoad(vendor.loadId, NOW);
      r.catch(() => undefined);
      return r;
    };
    const stops: Database = {
      query: (q, p) => owner.query(q, p),
      transaction: (fn) => owner.transaction((tx) => fn({ query: (q, p) => (q.includes('insert into ops.transfer (') ? Promise.reject(stopped) : tx.query(q, p)) })),
    };
    await expect(refuse(stops)).rejects.toBe(stopped);
    const l: Load = { id: t.id, refund: closedRefundKey(t.id), vendor: vendor.loadId, journal: closedKey(key) };
    expect(await ending(l)).toMatchObject({ corrected: 0, refund: undefined, asked: 0, left: expect.arrayContaining([expect.objectContaining({ type: 'suspense', n: '-80000' })]) as unknown });
    return { l, refuse };
  }

  // The load is open until its refund was sent, and the refund counts after that: at no point is the booking open for correction.
  it.each([['create', 1, 'refund'], ['create', 1, 'correction'], ['submit', 2, 'refund'], ['submit', 2, 'correction']] as const)("the %s of the refund of a closed member's load (its lock %i of the row) and the correction, the %s first: the correction is refused and the load is refunded", async (step, nth, first) => {
    const { l, refuse } = await refusedLoad();
    const correct = await approved(l);
    if (step === 'submit' && first === 'correction') {
      // The refund stands `created` when the correction takes the row, and its submit waits.
      await seed.services.transfers.create({ idempotencyKey: l.refund, kind: 'refund', fromPartyId: (await seed.services.transfers.get(l.id))!.toPartyId!, amount: money(80_000n, 'ILS') }, NOW);
    }
    const [refund, correction] = first === 'refund' ? await turns(l.id, refuse, correct, nth) : (await turns(l.id, correct, refuse)).reverse();
    expect(refund).toMatchObject({ status: 'fulfilled', value: { state: 'failed', failureCode: 'MEMBER_CLOSED' } });
    expect(correction).toMatchObject({ status: 'rejected', reason: { code: 'IDEMPOTENCY_CONFLICT' } });
    expect(await ending(l)).toEqual(REFUNDED);
    await expect(correct(appDb)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', message: expect.stringContaining('A refund of this load was made') as unknown });
    expect(await ending(l)).toEqual(REFUNDED);
  });

  /** Every side answers; a correction may be refused, and nothing else fails (a deadlock would). */
  const answered = (all: readonly PromiseSettledResult<unknown>[]) => {
    for (const r of all) if (r.status === 'rejected') expect(r).toMatchObject({ reason: { code: 'IDEMPOTENCY_CONFLICT' } });
  };

  it('two Closes and the corrections of both loads at once, none parked: each load ends corrected or refunded, and its journals sum to that', async () => {
    for (let i = 0; i < 8; i += 1) {
      const m = await member();
      const loads = [await m.load(30_000n), await m.load(50_000n)];
      const corrections = await Promise.all(loads.map(approved));
      const free = side(appDb, 't2013-free');
      const all = await Promise.allSettled([m.close(free), ...corrections.map((c) => c(free)), m.close(free), corrections[0]!(free)]);
      answered(all);
      for (const r of [all[0]!, all[3]!]) expect(r.status, String((r as PromiseRejectedResult).reason)).toBe('fulfilled');
      expect(await m.close(appDb)).toMatchObject({ state: 'closed' });
      for (const l of loads) {
        const end = await ending(l);
        expect(end).toEqual(end.corrected ? { ...CORRECTED, refund: end.refund } : REFUNDED);
        expect([undefined, 'cancelled', 'settled']).toContain(end.refund);
        if (end.corrected) expect(end.refund).not.toBe('settled');
      }
      expect(await m.purse()).toEqual([]);
    }
  });

  it("two refusals of a closed member's load and two executions of the correction at once, none parked: the load is refunded once", async () => {
    for (let i = 0; i < 8; i += 1) {
      const { l, refuse } = await refusedLoad();
      const correct = await approved(l);
      const free = side(appDb, 't2013-free');
      answered(await Promise.allSettled([refuse(free), correct(free), refuse(free), correct(free)]));
      await refuse(appDb);
      expect(await ending(l)).toEqual(REFUNDED);
    }
  });
});
