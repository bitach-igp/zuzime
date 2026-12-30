// TST-LED-003 the worker hosts the projection backfill sweep (T-1440, REQ-LED-003, REQ-WAL-002): discovery of per-diem and home accounts, whole-history listing from
// PROJECTION_HISTORY_FROM in 31-day windows, then a cursor window with overlap. PGlite and the member-account / institution-banking simulators; the body is
// ProjectionService (apps/api), these tests cover the hosting. B1 to B8 are the card's ids.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { StaticFlags } from '@zuz/api/billing/capabilities';
import { linkRef } from '@zuz/api/ops/external-ref';
import { createTestDatabase, type TestDatabase } from '@zuz/api/test-db';
import { PERDIEM_ACCOUNT_REF } from '@zuz/api/wallet/member-accounts';
import { money, uuidv7 } from '@zuz/domain';
import { fixedClock, InstitutionBankingSimulator, MemberAccountError, MemberAccountSimulator, type AdvanceableClock, type MemberAccountPort, type MemberAccountTransaction } from '@zuz/ports';
import { PROJECTION_BACKFILL_CYCLE_MS, PROJECTION_HISTORY_FROM, ProjectionBackfillJob } from './projection-backfill.ts';

const DAY = 86_400_000;
const usd = (n: bigint) => money(n, 'USD');
const at = (s: string) => new Date(s);
const ON = new StaticFlags(undefined, { 'ledger.projection': true, 'wallet.perDiem': true });

class Bank extends MemberAccountSimulator {
  calls: { accountRef: string; from: string; to: string }[] = [];
  down = new Set<string>();
  override async *transactions(input: { accountRef: string; from: string; to: string }): AsyncGenerator<MemberAccountTransaction> {
    this.calls.push(input);
    if (this.down.has(input.accountRef)) throw new MemberAccountError('PROVIDER_UNAVAILABLE', 'down');
    yield* super.transactions(input);
  }
}

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
}, 60_000);
afterAll(() => db.close());

let n = 0;
async function world(now: string, o: { flags?: StaticFlags; bound?: boolean } = {}) {
  const provider = `backfill-${++n}`;
  const clock = fixedClock('2026-01-02T00:00:00Z') as AdvanceableClock;
  const bank = new Bank(clock);
  const portCalls = { n: 0 };
  const job = new ProjectionBackfillJob({
    db,
    flags: o.flags ?? ON,
    market: 'IL',
    port: () => {
      portCalls.n += 1;
      return (o.bound ?? true) ? (bank as MemberAccountPort) : undefined;
    },
    provider: () => provider,
    banking: () => undefined,
    homeOf: async () => undefined,
    clock: () => at(now),
  });
  const institution = uuidv7(at(now));
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [institution]);
  const home = `h:bf${n}`;
  bank.fundHome(home, usd(1_000_000n));
  /** A per-diem account stored as the wallet stores it (an `ops.external_ref` row), opened at the bank at the clock. */
  const account = async (inst = institution) => {
    const enrolment = uuidv7(at(now));
    await db.query(`insert into org.member (id, institution_id, member_name, status) values ($1, $2, 'Noa', 'active')`, [enrolment, inst]);
    const opened = await bank.openAccount({ subjectId: enrolment, homeRef: home, owner: { firstName: 'T', lastName: 'O', email: `o${n}-${enrolment.slice(-6)}@example.test`, mobile: `+1415556${String(1000 + ++n)}` } }, `bf-open:${enrolment}`);
    if (opened.status === 'owner_rejected') throw new Error('unexpected');
    await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolment, provider, externalId: opened.accountRef });
    return { enrolment, accountRef: opened.accountRef };
  };
  const projection = async (enrolment: string) => (await db.query<{ id: string }>(`select id from ledger.projection_account where kind = 'per_diem' and subject_id = $1`, [enrolment])).rows[0]?.id;
  const cursor = async (enrolment: string) => {
    const r = await db.query<{ t: Date }>(`select c.listed_through as t from ops.projection_cursor c join ledger.projection_account a on a.id = c.account_id where a.subject_id = $1`, [enrolment]);
    return r.rows[0] ? new Date(r.rows[0].t) : undefined;
  };
  return { institution, provider, bank, clock, job, account, projection, cursor, portCalls };
}
const sum = async (accountId: string) => BigInt((await db.query<{ s: string }>(`select coalesce(sum(case direction when 'credit' then amount_minor else -amount_minor end), 0) as s from ledger.projection_entry where account_id = $1`, [accountId])).rows[0]!.s);
const entries = async (accountId: string) => BigInt((await db.query<{ n: string }>('select count(*) as n from ledger.projection_entry where account_id = $1', [accountId])).rows[0]!.n);

describe('the projection backfill job (T-1440)', () => {
  it('names its cycle: 10 minutes, and a history start before any Crowded account', () => {
    expect(PROJECTION_BACKFILL_CYCLE_MS).toBe(10 * 60_000);
    expect(PROJECTION_HISTORY_FROM.toISOString()).toBe('2026-01-01T00:00:00.000Z');
  });

  // TST-LED-003
  it('B1 two runs post each row once', async () => {
    const w = await world('2026-12-14T12:00:00Z');
    const a = await w.account();
    w.clock.advance(DAY);
    w.bank.credit(a.accountRef, usd(700n));
    const first = await w.job.run();
    const second = await w.job.run();
    expect(first).toMatchObject({ accounts: 1, posted: 1, unavailable: 0, errors: 0, errorClasses: [] });
    expect(second).toMatchObject({ accounts: 1, posted: 0 });
    expect(await entries((await w.projection(a.enrolment))!)).toBe(1n);
  });

  it('B2 a per-diem opened at the bank before it was discovered is listed from PROJECTION_HISTORY_FROM, opening row included, and the sum is the balance', async () => {
    const w = await world('2026-12-14T12:00:00Z');
    const a = await w.account(); // opened 2026-01-02, long before the projection account exists (opened_at = this run's now)
    w.bank.credit(a.accountRef, usd(1_000n));
    w.clock.advance(40 * DAY);
    w.bank.credit(a.accountRef, usd(250n));
    expect(await w.projection(a.enrolment)).toBeUndefined();
    await w.job.run();
    const id = (await w.projection(a.enrolment))!;
    expect(w.bank.calls[0]!.from).toBe(PROJECTION_HISTORY_FROM.toISOString());
    expect(await entries(id)).toBe(2n);
    expect(await sum(id)).toBe((await w.bank.account(a.accountRef)).balance.minor);
  });

  it('B8 catching up walks 31-day windows, at most 12 an account a run, and the cursor ends at the run\'s now', async () => {
    const w = await world('2027-06-01T00:00:00Z');
    const a = await w.account();
    await w.job.run();
    const starts = w.bank.calls.map((c) => Date.parse(c.from));
    expect(starts).toHaveLength(12);
    expect(starts.map((s, i) => s - PROJECTION_HISTORY_FROM.getTime() - i * 31 * DAY)).toEqual(Array(12).fill(0));
    expect((await w.cursor(a.enrolment))!.getTime()).toBe(PROJECTION_HISTORY_FROM.getTime() + 12 * 31 * DAY);
    w.bank.calls.length = 0;
    await w.job.run();
    expect((await w.cursor(a.enrolment))!.toISOString()).toBe('2027-06-01T00:00:00.000Z');
    expect(w.bank.calls.length).toBeLessThanOrEqual(12);
    // Caught up: one window from the cursor less 15 minutes.
    w.bank.calls.length = 0;
    await w.job.run();
    expect(w.bank.calls).toEqual([{ accountRef: a.accountRef, from: '2027-05-31T23:45:00.000Z', to: '2027-06-01T00:00:00.000Z' }]);
  });

  it('B3 one account unavailable: the others still post, unavailable is 1, its cursor is unchanged', async () => {
    const w = await world('2026-12-14T12:00:00Z');
    const bad = await w.account();
    const good = await w.account();
    w.bank.credit(good.accountRef, usd(5n));
    w.bank.down.add(bad.accountRef);
    await expect(w.job.run()).resolves.toMatchObject({ accounts: 2, posted: 1, unavailable: 1, errors: 0 });
    expect(await w.cursor(bad.enrolment)).toBeUndefined();
    expect(await w.cursor(good.enrolment)).toBeDefined();
  });

  it('B4 flags off: skipped, and no port is resolved or called', async () => {
    for (const flags of [new StaticFlags(undefined, { 'ledger.projection': false, 'wallet.perDiem': true }), new StaticFlags(undefined, { 'ledger.projection': true, 'wallet.perDiem': false })]) {
      const w = await world('2026-12-14T12:00:00Z', { flags });
      await w.account();
      await expect(w.job.run()).resolves.toEqual({ skipped: 'flag_off' });
      expect(w.portCalls.n).toBe(0);
      expect(w.bank.calls).toHaveLength(0);
    }
  });

  it('B5 no member-account binding: zero accounts and no throw', async () => {
    const w = await world('2026-12-14T12:00:00Z', { bound: false });
    await expect(w.job.run()).resolves.toEqual({ accounts: 0, posted: 0, unavailable: 0, errors: 0, errorClasses: [] });
  });

  it('B6 the 200-account cap: 201 accounts take two runs, the oldest cursor first', async () => {
    const w = await world('2026-12-14T12:00:00Z');
    const all = [];
    for (let i = 0; i < 201; i++) all.push(await w.account());
    const first = await w.job.run();
    expect(first).toMatchObject({ accounts: 200 });
    const listed = new Set(w.bank.calls.map((c) => c.accountRef));
    const left = all.filter((a) => !listed.has(a.accountRef));
    expect(left).toHaveLength(1);
    w.bank.calls.length = 0;
    await expect(w.job.run()).resolves.toMatchObject({ accounts: 200 });
    expect(w.bank.calls[0]!.accountRef).toBe(left[0]!.accountRef);
    expect(await w.cursor(left[0]!.enrolment)).toBeDefined();
  }, 120_000);

  it('B7 a second run while one is going answers skipped', async () => {
    const w = await world('2026-12-14T12:00:00Z');
    await w.account();
    const first = w.job.run();
    await expect(w.job.run()).resolves.toEqual({ skipped: 'running' });
    await first;
    await expect(w.job.run()).resolves.toMatchObject({ accounts: 1 });
  });

  it('a throw other than unavailable is counted by class and the run goes on', async () => {
    const w = await world('2026-12-14T12:00:00Z');
    const accounts = [await w.account(), await w.account()];
    const spy = vi.spyOn(w.bank, 'transactions').mockImplementationOnce(() => {
      throw new TypeError('x');
    });
    const r = await w.job.run();
    spy.mockRestore();
    expect(r).toMatchObject({ accounts: 2, errors: 1, errorClasses: ['TypeError'] });
    // Which one failed depends on id order; exactly one of the two has no cursor.
    expect((await Promise.all(accounts.map((a) => w.cursor(a.enrolment)))).filter((c) => c === undefined)).toHaveLength(1);
  });

  it('M1 an account of a US institution is not discovered by the IL job, and nor is its home', async () => {
    const w = await world('2026-12-14T12:00:00Z');
    const us = uuidv7();
    await db.query(`insert into org.institution (id, name, market) values ($1, 'US School', 'US')`, [us]);
    const theirs = await w.account(us);
    const mine = await w.account();
    const homeOf = vi.fn(async (_i: string): Promise<string | undefined> => undefined);
    const job = new ProjectionBackfillJob({ db, flags: ON, market: 'IL', port: () => w.bank as MemberAccountPort, provider: () => w.provider, banking: () => new InstitutionBankingSimulator(w.clock), homeOf, clock: () => at('2026-12-14T12:00:00Z') });
    await expect(job.run()).resolves.toMatchObject({ accounts: 1 });
    expect(await w.projection(theirs.enrolment)).toBeUndefined();
    expect(await w.projection(mine.enrolment)).toBeDefined();
    expect(homeOf).toHaveBeenCalledTimes(1);
    expect(homeOf).not.toHaveBeenCalledWith(us);
  });

  it('a homeOf value without the h: prefix is skipped quietly', async () => {
    const w = await world('2026-12-14T12:00:00Z');
    await w.account();
    const job = new ProjectionBackfillJob({ db, flags: ON, market: 'IL', port: () => w.bank as MemberAccountPort, provider: () => w.provider, banking: () => new InstitutionBankingSimulator(w.clock), homeOf: async () => 'nope', clock: () => at('2026-12-14T12:00:00Z') });
    await expect(job.run()).resolves.toMatchObject({ accounts: 1, errors: 0, errorClasses: [] });
  });

  it('D1 an institution with a per-diem home gets a home account and its rows are listed', async () => {
    const w = await world('2026-12-14T12:00:00Z');
    await w.account();
    const institution = w.institution;
    const sim = new InstitutionBankingSimulator(w.clock);
    const { entityRef } = await sim.createEntity({ holder: 'institution', institutionId: institution, legalName: 'ent_ok American Friends', ein: '12-3456789', idempotencyKey: `ent-${uuidv7()}` });
    sim.decide(entityRef);
    sim.post(entityRef, 'credit', usd(9_000n), 'funding');
    const job = new ProjectionBackfillJob({ db, flags: ON, market: 'IL', port: () => w.bank as MemberAccountPort, provider: () => w.provider, banking: () => sim, homeOf: async (i) => (i === institution ? `h:${entityRef}` : undefined), clock: () => at('2026-12-14T12:00:00Z') });
    await expect(job.run()).resolves.toMatchObject({ accounts: 2, posted: 1, errors: 0 });
    const home = (await db.query<{ id: string }>(`select id from ledger.projection_account where kind = 'home' and subject_id = $1`, [institution])).rows[0]!.id;
    expect(await sum(home)).toBe(9_000n);
  });

  it("M2 told both markets, the IL job discovers and lists a US institution's account and home under the US binding, on rows of its own market (T-2298)", async () => {
    const w = await world('2026-12-14T12:00:00Z');
    const us = uuidv7();
    await db.query(`insert into org.institution (id, name, market) values ($1, 'US School', 'US')`, [us]);
    const theirs = await w.account(us); // its refs are under w.provider, which is the US binding's name here
    w.bank.credit(theirs.accountRef, usd(700n));
    const sim = new InstitutionBankingSimulator(w.clock);
    const { entityRef } = await sim.createEntity({ holder: 'institution', institutionId: us, legalName: 'ent_ok US School', ein: '12-3456789', idempotencyKey: `ent-${uuidv7()}` });
    sim.decide(entityRef);
    sim.post(entityRef, 'credit', usd(9_000n), 'funding');
    const [ilBank, ilBanking] = [new Bank(w.clock), new InstitutionBankingSimulator(w.clock)];
    const homeOf = vi.fn(async (i: string, m: string): Promise<string | undefined> => (i === us && m === 'US' ? `h:${entityRef}` : undefined));
    const job = (markets?: readonly ('IL' | 'US')[]) =>
      new ProjectionBackfillJob({
        db, flags: ON, market: 'IL', ...(markets ? { markets } : {}), homeOf, clock: () => at('2026-12-14T12:00:00Z'),
        port: (m) => (m === 'US' ? w.bank : ilBank) as MemberAccountPort,
        provider: (m) => (m === 'US' ? w.provider : `${w.provider}-il`),
        banking: (m) => (m === 'US' ? sim : ilBanking),
      });
    const rows = async () => (await db.query<{ kind: string; market: string; id: string }>(`select kind, market, id from ledger.projection_account where subject_id in ($1, $2) order by kind`, [us, theirs.enrolment])).rows;
    await expect(job().run()).resolves.toMatchObject({ accounts: 0, posted: 0 });
    expect(await rows()).toEqual([]);
    expect(homeOf).not.toHaveBeenCalled();
    await expect(job(['IL', 'US']).run()).resolves.toMatchObject({ accounts: 2, posted: 2, errors: 0 });
    const made = await rows();
    expect(made.map(({ kind, market }) => [kind, market])).toEqual([['home', 'IL'], ['per_diem', 'IL']]);
    expect(await Promise.all(made.map((r) => sum(r.id)))).toEqual([9_000n, 700n]);
    expect(ilBank.calls).toEqual([]);
    await expect(job(['IL', 'US']).run()).resolves.toMatchObject({ accounts: 2, posted: 0 });
  });

  it('M3 a market of the list with no binding is left out and the other still runs (T-2298)', async () => {
    const w = await world('2026-12-14T12:00:00Z');
    const mine = await w.account();
    const job = new ProjectionBackfillJob({ db, flags: ON, market: 'IL', markets: ['IL', 'US'], port: (m) => (m === 'IL' ? (w.bank as MemberAccountPort) : undefined), provider: () => w.provider, banking: () => undefined, homeOf: async () => undefined, clock: () => at('2026-12-14T12:00:00Z') });
    await expect(job.run()).resolves.toMatchObject({ accounts: 1, errors: 0 });
    expect(await w.projection(mine.enrolment)).toBeDefined();
  });
});
