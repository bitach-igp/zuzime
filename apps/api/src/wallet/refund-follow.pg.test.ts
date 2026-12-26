// T-2014 on real Postgres (TST-WAL-005, TST-LED-001; REQ-WAL-005, REQ-LED-001): the worker's sweep of the refunds of loads beside a Close, a second
// sweep, a ledger correction, a recovery and the case of a refund that stays under way, on two connections as `club_app`. One side is parked right after
// a lock it took until the other is seen waiting for it (bounded, never slept for); then both run on. PGlite is one connection and cannot overlap them.
// Runs only when TEST_PG_URL (owner: seeds, the wait, the reads) and TEST_PG_URL_APP (`club_app`: the services under test) both name a migrated
// Postgres 16. A sweep takes every refund of its market that is due, and other files use the same database at the same time: each test here lives on a
// day of its own in 2019, before any of theirs, so its sweeps find its own refunds only.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { money, Secret, uuidv7 } from '@zuz/domain';
import { FundingError, type FundingPort } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { LedgerCorrections } from '../approvals/ledger-correction.ts';
import { ApprovalService, type Approver } from '../approvals/service.ts';
import { AuditService } from '../audit/service.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import type { Database, QueryResult, SqlClient } from '../db.ts';
import { PostgresLedger } from '../ledger/post.ts';
import { linkRef } from '../ops/external-ref.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';
import { settleKey } from '../transfers/journal-keys.ts';
import { ClosureService } from './closure.ts';
import { closedKey, closedRefundKey, markRefundRead } from './load-closed.ts';
import { refundKey } from './load-refunds.ts';
import { runLoad } from './loads.ts';
import { followRefunds } from './refund-follow.ts';

const ownerUrl = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = ownerUrl && appUrl ? describe : describe.skip;
/** Above the waits of a test and its seeding. */
const TEST_MS = 60_000;
const DAY = 86_400_000;
const MINUTE = 60_000;
const rnd = () => randomBytes(6).toString('hex');
const finance = (): Approver => ({ partyId: uuidv7(), role: 'finance' });

type Match = (sql: string, params?: readonly unknown[]) => boolean;
/** Parks right after the `nth` statement that matches was answered, until `release`. */
function park(match: Match, nth: number) {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let enter!: () => void;
  const entered = new Promise<void>((r) => (enter = r));
  let met = 0;
  const after = async (sql: string, params?: readonly unknown[]): Promise<void> => {
    if (!match(sql, params) || (met += 1) !== nth) return;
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
const rowOf = (id: string): Match => (sql, params) => FOR_UPDATE.test(sql) && params?.[0] === id;
const ON_ROW = '%from ops.transfer where id = $1 for update%';
const ON_WALLET = '%pg_advisory_xact_lock%';
/**
 * The refund's row as one statement takes it, where a test is about that taker: the record of a provider call (T-2230) takes the row of a submitted
 * refund too, before the refund's end and its case.
 */
const taking = (statement: string, id: string): Match => (sql, params) => sql === `${statement} from ops.transfer where id = $1 for update` && params?.[0] === id;
/** The case of a refund that stays under way. */
const CASE_OF = 'select state, updated_at';
/** An end of a refund (`transfers.apply`). */
const END_OF = 'select *';

run('TST-WAL-005, TST-LED-001: the sweep of refunds takes turns on real Postgres (T-2014)', { timeout: TEST_MS }, () => {
  let owner: PgDatabase;
  let appDb: PgDatabase;
  let host: SimulatorHost;
  let appOn: (db: Database) => App;
  let seed: App;
  const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
  let now = new Date(Date.parse('2019-01-01T00:00:00Z') + Math.floor(Math.random() * 300 * DAY));

  beforeAll(async () => {
    owner = createPgDatabase(ownerUrl!, { max: 4 });
    appDb = createPgDatabase(appUrl!, { max: 12, statementTimeoutMs: 20_000 });
    expect((await appDb.query<{ u: string }>('select current_user as u')).rows[0]!.u).toBe('club_app');
    host = new SimulatorHost();
    freshSimulatorIds([host]);
    const common = { registry: host.registry, market: 'IL' as const, signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => now, pii, flags: new StaticFlags(undefined, { 'wallet.enabled': true }) };
    appOn = (db) => createApp({ ...common, db, identity: new PostgresIdentityRepository(db, pii) });
    seed = appOn(owner);
  }, 90_000);
  beforeEach(() => void (now = new Date(now.getTime() + DAY)));
  afterAll(async () => { await owner.close(); await appDb.close(); });

  const quiet = <T,>(p: Promise<T>): Promise<T> => (p.catch(() => undefined), p);
  const funding = () => host.simulators.funding;
  /** One side's services with a provider that may answer otherwise. */
  const answering = (db: Database, port: Partial<FundingPort>) => {
    const { loads, closure } = appOn(db).services;
    const asked = Object.assign(Object.create(funding()) as FundingPort, port);
    const own = (closure as unknown as { d: ConstructorParameters<typeof ClosureService>[0] }).d;
    return { ...loads.closedRefundDeps, port: asked, closure: new ClosureService({ ...own, port: asked }) };
  };
  /** A run of the sweep `after` this test's instant, optionally with a provider that answers otherwise. */
  const sweep = (after: number, port: Partial<FundingPort> = {}) => (db: Database) => quiet(followRefunds(answering(db, port), new Date(now.getTime() + after)));
  const down = () => Promise.reject(new FundingError('PROVIDER_UNAVAILABLE', 'down'));
  const DOWN: Partial<FundingPort> = { refund: down, getRefund: down };

  async function member() {
    const party = uuidv7();
    await new PostgresIdentityRepository(owner, pii).createUser({ partyId: party, phone: `+9725${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`, status: 'active', roles: [], createdAt: now.toISOString() });
    const close = (db: Database, after = 0) => quiet(appOn(db).services.closure.close(party, new Date(now.getTime() + after)));
    const input = (minor: bigint, pm = 'pm_ok') => ({ payerPartyId: party, memberPartyId: party, method: 'card' as const, amount: money(minor, 'ILS'), paymentMethodId: pm });
    const load = async (minor: bigint, pm?: string) => {
      const { transfer } = await runLoad(seed.services.loads, input(minor, pm), `t2014-load-${rnd()}`, now);
      return { id: transfer.id, refund: refundKey(party, transfer.id), vendor: (await seed.services.loads.vendorLoadOf(transfer.id))!, journal: settleKey(transfer.idempotencyKey) };
    };
    const status = async () => (await owner.query<{ status: string }>('select status::text from identity.user_account where party_id = $1', [party])).rows[0]!.status;
    const audits = async () => (await owner.query(`select 1 from audit.entry where action = 'account.closed' and subject = $1`, [party])).rows.length;
    const purse = async () => (await owner.query(`select a.type from ledger.account a join ops.account_balance b on b.account_id = a.id where a.owner_party_id = $1 and b.balance_minor <> 0`, [party])).rows;
    return { party, close, input, load, status, audits, purse };
  }
  type Load = Pick<Awaited<ReturnType<Awaited<ReturnType<typeof member>>['load']>>, 'id' | 'refund' | 'vendor' | 'journal'>;

  /** A member with one load whose refund stands `created`, or `submitted` with no reference. */
  async function stopped(state: 'created' | 'submitted' = 'created') {
    const m = await member();
    const l = await m.load(80_000n);
    const { id } = await seed.services.transfers.create({ idempotencyKey: l.refund, kind: 'refund', fromPartyId: m.party, amount: money(80_000n, 'ILS') }, now);
    // Marked once before: a first mark is an insert whose foreign key waits for the refund's row, ahead of the lock a test is about.
    await markRefundRead(owner, id, now);
    if (state === 'submitted') expect((await sweep(10 * MINUTE, DOWN)(owner)).errors).toEqual([{ transferId: id, code: 'PROVIDER_UNAVAILABLE' }]);
    expect((await seed.services.transfers.get(id))!.state).toBe(state);
    return { m, l, id };
  }

  /** The execution of a correction of the load's journal that both approvers have approved and nobody has executed. */
  async function approved(l: Load) {
    const journalId = (await owner.query<{ id: string }>('select id from ledger.journal where idempotency_key = $1', [l.journal])).rows[0]!.id;
    const approvals = new ApprovalService(owner);
    const { id } = await approvals.request({ kind: 'ledger_correction', subject: `ledger-correction:t2014-${rnd()}`, scope: 'platform', requestedBy: finance(), payload: { journalId, reason: 'booked twice' } }, now);
    for (let i = 0; i < 2; i += 1) await approvals.decide(id, finance(), 'approve', now, { expectedKind: 'ledger_correction' });
    return (db: Database) => quiet(new LedgerCorrections(db, new ApprovalService(db), new PostgresLedger(db), new AuditService(db)).approve(id, finance(), now));
  }
  /** What stands for the load: its journal corrected, its refund's state and journals, how often the provider refunded it, and what is left of both on any account. */
  async function ending(l: Load) {
    const corrected = (await owner.query('select 1 from ledger.journal c join ledger.journal j on j.id = c.reverses_id where j.idempotency_key = $1', [l.journal])).rows.length;
    const refund = await seed.services.transfers.byKey(l.refund);
    const ids = [l.id, ...(refund ? [refund.id] : [])];
    const left = (await owner.query(`select a.type from ledger.posting p join ledger.journal j on j.id = p.journal_id join ledger.account a on a.id = p.account_id where j.transfer_id = any($1::uuid[]) group by a.id, a.type having sum(p.amount_minor) <> 0`, [ids])).rows;
    const kinds = refund ? (await owner.query<{ kind: string }>('select kind from ledger.journal where transfer_id = $1 order by id', [refund.id])).rows.map((r) => r.kind) : [];
    return { corrected, refund: refund?.state, journals: kinds, asked: funding().refundCount(l.vendor), left };
  }
  const REFUNDED = { corrected: 0, refund: 'settled', journals: ['refund_hold', 'refund'], asked: 1, left: [] };
  const refusedByRefund = { status: 'rejected', reason: { code: 'IDEMPOTENCY_CONFLICT', message: expect.stringContaining('A refund of this load') as unknown } };
  const casesOf = async (id: string) => (await owner.query<{ reason: string; status: string }>(`select payload->>'reason' as reason, status::text from ops.case where kind = 'recon_break' and payload->>'transferId' = $1`, [id])).rows;

  /** `first` holds what `match` locked, the `nth` time it does; `second` is seen waiting for it in a statement like `on`; then both run on. */
  async function turns<A, B>(match: Match, nth: number, first: (db: Database) => Promise<A>, second: (db: Database) => Promise<B>, on: string): Promise<[PromiseSettledResult<A>, PromiseSettledResult<B>]> {
    const names = roundNames('t2014', 'first', 'second');
    const p = park(match, nth);
    const one = quiet(first(side(appDb, names.first, p.after)));
    let two: Promise<B> | undefined;
    try {
      await Promise.race([p.entered, one.then(() => { throw new Error('answered before it had the lock'); })]);
      two = quiet(second(side(appDb, names.second)));
      await waitForLockWait(owner, { like: on, waiter: names.second, holder: names.first });
    } finally {
      p.release();
      await Promise.allSettled([one, two]);
    }
    return Promise.allSettled([one, two]);
  }
  /** Every run answers, a sweep without an error in it. */
  const clean = (...all: PromiseSettledResult<unknown>[]) => {
    for (const r of all) {
      expect(r.status, String((r as PromiseRejectedResult).reason)).toBe('fulfilled');
      expect((r as PromiseFulfilledResult<{ errors?: unknown[] }>).value.errors ?? []).toEqual([]);
    }
  };

  it.each(['the sweep first', 'the Close first', 'two sweeps'] as const)('one created refund, %s: one set-aside, one refund at the provider, one settle, one closing', async (who) => {
    const { m, l, id } = await stopped();
    const due = sweep(10 * MINUTE);
    // The second sweep is a later one: it is due again while the first still stands.
    const [one, two] = who === 'the sweep first' ? [due, m.close] : who === 'the Close first' ? [m.close, due] : [due, sweep(20 * MINUTE)];
    // The set-aside has the lock of the wallet and the refund's row; the other's set-aside waits for the wallet.
    clean(...(await turns<unknown, unknown>(rowOf(id), 1, one, two, ON_WALLET)));
    expect(await ending(l)).toEqual(REFUNDED);
    expect([await m.status(), await m.audits(), await m.purse()]).toEqual(['closed', 1, []]);
  });

  it.each(['submit', 'correction'] as const)("the sweep's submit and a correction of the load, the %s with the load's row first: the refund was made first, so the correction is refused and the load refunded", async (first) => {
    const { m, l } = await stopped();
    const correct = await approved(l);
    const due = sweep(10 * MINUTE);
    // A correction that takes from the wallet holds its lock (T-2150), so the sweep behind it waits there, before it reaches the row.
    const [swept, correction] = first === 'submit' ? await turns(rowOf(l.id), 1, due, correct, ON_ROW) : ((await turns(rowOf(l.id), 1, correct, due, ON_WALLET)).reverse() as [PromiseSettledResult<unknown>, PromiseSettledResult<unknown>]);
    clean(swept);
    expect(correction).toMatchObject(refusedByRefund);
    expect(await ending(l)).toEqual(REFUNDED);
    expect(await m.status()).toBe('closed');
  });

  it.each(['check', 'correction'] as const)("the check before a refund of an ended load is asked for again and a correction of its booking, the %s with the load's row first: the correction is refused and the refund settles", async (first) => {
    const m = await member();
    const { loads, transfers } = seed.services;
    const key = `t2014-late-${rnd()}`;
    const t = await loads.submit(await loads.begin(m.input(80_000n), key, now), now);
    const vendor = await loads.pull(m.input(80_000n), key);
    await loads.link(t, vendor);
    expect((await m.close(owner)).state).toBe('closed');
    // The refund was made and its answer lost; then the provider sent the load back.
    funding().loseNextRefundAnswer();
    await expect(loads.applyVendorLoad(vendor.loadId, now)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    await loads.fail((await transfers.get(t.id))!, 'RETURNED', now);
    const l: Load = { id: t.id, refund: closedRefundKey(t.id), vendor: vendor.loadId, journal: closedKey(key) };
    expect(await ending(l)).toMatchObject({ corrected: 0, refund: 'submitted', journals: [] });
    const correct = await approved(l);
    const due = sweep(10 * MINUTE);
    const [swept, correction] = first === 'check' ? await turns(rowOf(l.id), 1, due, correct, ON_ROW) : ((await turns(rowOf(l.id), 1, correct, due, ON_ROW)).reverse() as [PromiseSettledResult<unknown>, PromiseSettledResult<unknown>]);
    clean(swept);
    expect(correction).toMatchObject(refusedByRefund);
    expect(await ending(l)).toEqual({ ...REFUNDED, journals: ['refund'] });
  });

  it("the case of a refund has the refund's row and its settle waits: the case is opened, and the refund settles", async () => {
    const { m, l, id } = await stopped('submitted');
    // The Close wrote its call down (T-2230) and is at the provider. It links the answer while the case holds the row, and only then waits: at 10
    // days that is a case too.
    const names = roundNames('t2014', 'first', 'second');
    let atProvider!: () => void;
    const asked = new Promise<void>((r) => (atProvider = r));
    let answer!: () => void;
    const answered = new Promise<void>((r) => (answer = r));
    const held: Partial<FundingPort> = { refund: async (input, key) => (atProvider(), await answered, funding().refund(input, key)) };
    const closing = quiet(answering(side(appDb, names.second), held).closure.close(m.party, now));
    const p = park(taking(CASE_OF, id), 1);
    let sweeping: ReturnType<ReturnType<typeof sweep>> | undefined;
    try {
      await Promise.race([asked, closing.then(() => { throw new Error('answered before it asked the provider'); })]);
      sweeping = sweep(10 * DAY, DOWN)(side(appDb, names.first, p.after));
      await Promise.race([p.entered, sweeping.then(() => { throw new Error('answered before it had the lock'); })]);
      answer();
      await waitForLockWait(owner, { like: ON_ROW, waiter: names.second, holder: names.first });
    } finally {
      answer();
      p.release();
      await Promise.allSettled([sweeping, closing]);
    }
    const [swept, closed] = await Promise.allSettled([sweeping!, closing]);
    expect(swept).toMatchObject({ value: { open: 1, cases: 1, errors: [{ code: 'PROVIDER_UNAVAILABLE' }] } });
    clean(closed);
    expect(await casesOf(id)).toEqual([{ reason: 'refund_stuck', status: 'open' }]);
    expect([await ending(l), await m.status()]).toEqual([REFUNDED, 'closed']);
  });

  it("the case of a refund has the refund's row and a Close that has not asked waits: the case is of a refund with no answer kept, and the refund settles", async () => {
    const { m, l, id } = await stopped('submitted');
    // The Close writes its call down under the row before it asks (T-2230), so no answer is kept when the case is opened.
    const [swept, closed] = await turns(taking(CASE_OF, id), 1, sweep(10 * DAY, DOWN), m.close, ON_ROW);
    expect(swept).toMatchObject({ value: { open: 1, cases: 1, errors: [{ code: 'PROVIDER_UNAVAILABLE' }] } });
    clean(closed);
    expect(await casesOf(id)).toEqual([{ reason: 'refund_unlinked', status: 'open' }]);
    expect([await ending(l), await m.status()]).toEqual([REFUNDED, 'closed']);
  });

  it("the end of a refund has the refund's row and the case waits: the refund ended first, so no case is opened", async () => {
    // Refused by the provider, and sent before amounts were set aside (T-2011): no journal comes before its end, which the Close holds here.
    const m = await member();
    const l = await m.load(80_000n, 'pm_norefund');
    const { transfers } = seed.services;
    const { id } = await transfers.create({ idempotencyKey: l.refund, kind: 'refund', fromPartyId: m.party, amount: money(80_000n, 'ILS') }, now);
    await transfers.apply(id, 'submit', now);
    await markRefundRead(owner, id, now);
    const [closed, swept] = await turns(taking(END_OF, id), 1, m.close, sweep(10 * DAY, DOWN), ON_ROW);
    expect(closed).toMatchObject({ value: { state: 'blocked', blockedReason: 'REFUND_FAILED' } });
    expect(swept).toMatchObject({ value: { taken: 1, open: 1, cases: 0, errors: [{ code: 'PROVIDER_UNAVAILABLE' }] } });
    expect((await transfers.get(id))!.state).toBe('failed');
    expect(await casesOf(id)).toEqual([]);
  });

  it("a recovery has the member's row and the closing by the sweep waits: the refund is settled and the account stays open", async () => {
    const { m, l } = await stopped();
    const USER = /from identity\.user_account where party_id = \$1 for update/;
    const recovery = (db: Database) =>
      db.transaction(async (tx) => {
        await tx.query('select 1 from identity.user_account where party_id = $1 for update', [m.party]);
        await tx.query(`insert into identity.restriction (party_id, until, reason) values ($1, $2, 'otp_recovery')`, [m.party, new Date(now.getTime() + DAY)]);
      });
    const [, swept] = await turns((sql) => USER.test(sql), 1, recovery, sweep(10 * MINUTE), '%from identity.user_account where party_id = $1 for update%');
    clean(swept);
    expect([await ending(l), await m.status(), await m.audits()]).toEqual([REFUNDED, 'active', 0]);
  });

  it.each(['the recovery', 'the read'] as const)("a recovery begins beside a member's read that settles the last refund, %s with the member's row first: recovered, the account stays open until the next Close; closed, the recovery finds it closed", async (who) => {
    const { m, l, id } = await stopped('submitted');
    const answer = await funding().refund({ loadId: l.vendor, amount: money(80_000n, 'ILS') }, l.refund);
    await linkRef(owner, { entityType: 'refund', entityId: id, provider: 'simulator', externalId: answer.refundId });
    const USER = /from identity\.user_account where party_id = \$1 for update/;
    const recovery = (db: Database) =>
      db.transaction(async (tx) => {
        const { status } = (await tx.query<{ status: string }>('select status::text as status from identity.user_account where party_id = $1 for update', [m.party])).rows[0]!;
        if (status !== 'closed') await tx.query(`insert into identity.restriction (party_id, until, reason) values ($1, $2, 'otp_recovery')`, [m.party, new Date(now.getTime() + DAY)]);
        return status;
      });
    const read = (db: Database) => quiet(appOn(db).services.closure.status(m.party, now));
    const order = who === 'the recovery' ? await turns<unknown, unknown>((sql) => USER.test(sql), 1, recovery, read, '%from identity.user_account where party_id = $1 for update%') : (await turns<unknown, unknown>((sql) => USER.test(sql), 1, read, recovery, '%from identity.user_account where party_id = $1 for update%')).reverse();
    expect(order).toMatchObject(who === 'the recovery' ? [{ value: 'active' }, { value: { state: 'open' } }] : [{ value: 'closed' }, { value: { state: 'closed' } }]);
    expect(await ending(l)).toEqual(REFUNDED);
    expect([await m.status(), await m.audits()]).toEqual(who === 'the recovery' ? ['active', 0] : ['closed', 1]);
    if (who === 'the recovery') expect(await m.close(appDb, 2 * DAY)).toMatchObject({ state: 'closed' });
  });

  it.each(['the Close', 'the sweep'] as const)("a created refund of before a recovery, after the hold, %s with the refund's row first: one refund at the provider, nothing left aside, one closing", async (who) => {
    const { m, l, id } = await stopped();
    await owner.query(`insert into identity.restriction (party_id, until, reason) values ($1, $2, 'otp_recovery')`, [m.party, new Date(now.getTime() + DAY)]);
    const close = (db: Database) => m.close(db, 2 * DAY);
    const due = sweep(2 * DAY);
    const [one, two] = who === 'the Close' ? [close, due] : [due, close];
    clean(...(await turns<unknown, unknown>(rowOf(id), 1, one, two, ON_ROW)));
    // The Close sets the amount aside first: the sweep leaves that refund to it. The sweep ends it first: that Close answers `open`,
    // as for any refund that is cancelled while it runs, and the next one refunds the load anew.
    if (who === 'the sweep') {
      expect([await m.status(), (await seed.services.transfers.byKey(l.refund))!.state, funding().refundCount(l.vendor)]).toEqual(['active', 'cancelled', 0]);
      expect(await close(appDb)).toMatchObject({ state: 'closed' });
    }
    const refunds = (await owner.query<{ key: string; state: string }>(`select idempotency_key as key, state::text from ops.transfer where kind = 'refund' and from_party_id = $1 order by idempotency_key`, [m.party])).rows;
    expect(refunds).toEqual(who === 'the Close' ? [{ key: l.refund, state: 'settled' }] : [{ key: l.refund, state: 'cancelled' }, { key: `${l.refund}:2`, state: 'settled' }]);
    expect(funding().refundCount(l.vendor)).toBe(1);
    expect([await m.status(), await m.audits(), await m.purse()]).toEqual(['closed', 1, []]);
  });

  it('two sweeps, two Closes and the corrections of both loads at once, none parked: no deadlock, each load ends corrected or refunded, one closing', async () => {
    for (let i = 0; i < 8; i += 1) {
      const { m, l } = await stopped();
      const other = await m.load(30_000n);
      const corrections = [await approved(l), await approved(other)];
      const free = side(appDb, 't2014-free');
      const due = sweep(10 * MINUTE);
      const [a, b, c, d, ...rest] = await Promise.allSettled<unknown>([due(free), m.close(free), due(free), m.close(free), corrections[0]!(free), corrections[1]!(free)]);
      clean(a!, b!, c!, d!);
      for (const r of rest) if (r.status === 'rejected') expect(r).toMatchObject({ reason: { code: 'IDEMPOTENCY_CONFLICT' } });
      expect(await m.close(appDb)).toMatchObject({ state: 'closed' });
      expect(await ending(l)).toEqual(REFUNDED);
      const end = await ending(other);
      if (end.corrected) expect(end).toMatchObject({ corrected: 1, asked: 0, left: [] });
      else expect(end).toEqual(REFUNDED);
      expect([await m.audits(), await m.purse()]).toEqual([1, []]);
    }
  });
});
