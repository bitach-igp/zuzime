// TST-CRD-005 the worker hosts the card-authorization sweep (T-1459, REQ-CRD-005, REQ-LED-003): a `club` job (T-1463) on a 6-hour cycle, the port resolved WHEN the job
// runs, off with `ledger.projection` or `ledger.projection.cardAuthorizations`. The sweep body is ProjectionCardService.sweepCard (apps/api); these tests cover the hosting:
// the flags, one row per change across runs and one account's failure not stopping the others and a US-market account swept by this worker (the binding and overlap tests are T-1462, built below).
// T-1466 (B0 to B3): the sweep reads each account through its OWN market's member-card binding, whichever market's worker runs it.
// T-1464 (S10 to S15): a slice that keeps failing is recorded per run (insert-only ops.projection_slice_failure) and, at the 4th failed run in a row, opens one staff case; a run that is
// an outage (at least 10 slices read and at least half failed) writes nothing at all.
// T-1468 (E1 to E6): a card whose sweep THROWS (a real card cannot be made to, so every test stubs `sweepCard`) is recorded per run (insert-only ops.projection_card_error) and, at the 4th error in a
// row, opens one staff case; FEATURE_OFF is left out of every count; a run where at least 10 cards were attempted and half threw is systemic and writes no card-error rows.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRegistry } from '@zuz/api/registry';
import { PERDIEM_CARD_REF } from '@zuz/api/cards/per-diem-card';
import { StaticFlags } from '@zuz/api/billing/capabilities';
import { ensureAccount } from '@zuz/api/ledger/projection';
import { PROJECTION_AUTHORIZATION_FAILING_CASE, PROJECTION_AUTHORIZATION_UNAVAILABLE_CASE, PROJECTION_CARD_FLAG, ProjectionCardService } from '@zuz/api/ledger/projection-cards';
import { linkRef } from '@zuz/api/ops/external-ref';
import { createTestDatabase, type TestDatabase } from '@zuz/api/test-db';
import { DomainError, Secret, money, uuidv7 } from '@zuz/domain';
import { MemberCardError, MemberCardSimulator, type MemberCardAuthorization, type MemberCardPort } from '@zuz/ports';
import { ProjectionCardSweepJob } from './projection-card-sweep.ts';

const T0 = new Date('2026-12-01T12:00:00Z');
const NOW = new Date('2026-12-06T12:00:00Z');
const usd = (n: number) => money(BigInt(n), 'USD');

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
}, 60_000);
afterAll(() => db.close());

let n = 0;
/** A market with `count` per-diem accounts, each with a card of its own chapter and one authorization made on T0; `down` names chapters whose reads fail like a 503. */
async function market(o: { projection?: boolean; cards?: boolean; bound?: boolean; accounts?: number; accountMarket?: 'IL' | 'US'; noCard?: boolean; gate?: Promise<void> } = {}) {
  const provider = `sweep-prov-${++n}`;
  const sim = new MemberCardSimulator();
  const reads: string[] = [];
  const down = new Set<string>();
  const factory = { calls: 0 };
  const ctl: { now: Date; failIf?: ((i: { cardRef: string; from: string }) => boolean) | undefined } = { now: NOW };
  const port: MemberCardPort = {
    freezeCard: (r, k) => sim.freezeCard(r, k),
    unfreezeCard: (r, k) => sim.unfreezeCard(r, k),
    closeCard: (r, k) => sim.closeCard(r, k),
    reportLost: (r, k) => sim.reportLost(r, k),
    reportStolen: (r, k) => sim.reportStolen(r, k),
    cardStatus: (r) => sim.cardStatus(r),
    authorizations: (i) => {
      reads.push(i.cardRef);
      return (async function* (): AsyncGenerator<MemberCardAuthorization> {
        if (o.gate) await o.gate;
        if (down.has(i.cardRef) || ctl.failIf?.(i)) throw new MemberCardError('PROVIDER_UNAVAILABLE', 'The card provider is not available');
        yield* sim.authorizations(i);
      })();
    },
  };
  const accounts: { accountId: string; cardRef: string; auth: string }[] = [];
  for (let k = 0; k < (o.accounts ?? 1); k++) {
    const chapter = `ch-sweep-${n}-${k}`;
    const cardRef = sim.addCard(chapter);
    const subjectId = uuidv7(T0);
    if (!o.noCard) await linkRef(db, { entityType: PERDIEM_CARD_REF, entityId: subjectId, provider, externalId: cardRef });
    const accountId = await ensureAccount(db, { kind: 'per_diem', subjectId, accountRef: `d:${chapter}:1`, provider, currency: 'USD', market: o.accountMarket ?? 'US', now: T0 });
    accounts.push({ accountId, cardRef, auth: sim.authorize(cardRef, usd(1000 + k), { at: T0.toISOString() }) });
  }
  const flags = new StaticFlags(undefined, { 'ledger.projection': o.projection ?? true, [PROJECTION_CARD_FLAG]: o.cards ?? true });
  const job = new ProjectionCardSweepJob({
    db,
    flags,
    bindingFor: () => ((factory.calls += 1), o.bound === false ? undefined : { port, provider }),
    clock: () => ctl.now,
  });
  const rowsOf = async (accountId: string) => (await db.query<{ status: string; seq: number }>('select status, seq from ledger.projection_authorization where account_id = $1 order by seq', [accountId])).rows.map((r) => `${r.seq}:${r.status}`);
  /** Runs the job `k` times, 6 hours apart, the clock moving on from the last run. */
  const runs = async (k: number) => {
    for (let j = 0; j < k; j++) {
      await job.run();
      ctl.now = new Date(ctl.now.getTime() + 6 * 60 * 60_000);
    }
  };
  const slices = async (accountId: string) =>
    (await db.query<{ grid_start: Date; ok: boolean }>('select grid_start, ok from ops.projection_slice_failure where account_id = $1 order by run_at, grid_start', [accountId])).rows.map((r) => `${new Date(r.grid_start).toISOString().slice(0, 10)}:${r.ok ? 'ok' : 'fail'}`);
  const cases = async (accountId: string) =>
    (await db.query<{ id: string; status: string; dedupe_key: string; payload: Record<string, unknown> }>(`select id, status, dedupe_key, payload from ops.case where kind = $1 and payload->>'accountId' = $2 order by opened_at, id`, [PROJECTION_AUTHORIZATION_UNAVAILABLE_CASE, accountId])).rows;
  return { sim, job, accounts, reads, down, factory, rowsOf, ctl, runs, slices, cases };
}

describe('ProjectionCardSweepJob', () => {
  it('W1 a capture days after the authorization is recorded for every account; a second run adds nothing', async () => {
    const m = await market({ accounts: 2 });
    expect(await m.job.run()).toMatchObject({ accounts: 2, posted: 2, unavailable: 0, rejected: 0, errors: 0 });
    for (const a of m.accounts) m.sim.complete(a.auth);
    expect(await m.job.run()).toMatchObject({ accounts: 2, posted: 2 });
    expect(await m.job.run()).toMatchObject({ accounts: 2, posted: 0 });
    for (const a of m.accounts) expect(await m.rowsOf(a.accountId)).toEqual(['1:authorized', '2:completed']);
  });

  it('W2 either flag off: skipped, and the port is never resolved or read', async () => {
    for (const o of [{ projection: false }, { cards: false }]) {
      const m = await market(o);
      expect(await m.job.run()).toEqual({ skipped: 'flag_off' });
      expect(m.factory.calls).toBe(0);
      expect(m.reads).toEqual([]);
    }
  });

  it('W4 one account unavailable: the others are still swept and it is counted, with no id in the answer', async () => {
    const m = await market({ accounts: 3 });
    m.down.add(m.accounts[1]!.cardRef);
    const r = await m.job.run();
    expect(r).toMatchObject({ accounts: 3, posted: 2, unavailable: 1, errors: 0 });
    expect(JSON.stringify(r)).not.toMatch(/ch-sweep|sweep-prov|[0-9a-f]{8}-[0-9a-f]{4}/);
    expect(await m.rowsOf(m.accounts[1]!.accountId)).toEqual([]);
    expect(await m.rowsOf(m.accounts[2]!.accountId)).toEqual(['1:authorized']);
  });

  it('W5 a US-market account (every per-diem account is, and prod runs only the IL worker) is swept: there is no market filter', async () => {
    const m = await market({ accountMarket: 'US' });
    expect(await m.job.run()).toMatchObject({ accounts: 1, posted: 1 });
    expect(await m.rowsOf(m.accounts[0]!.accountId)).toEqual(['1:authorized']);
  });

  it('W3 no member-card binding: zeros and no throw; an account with no stored card ref is skipped with no port read', async () => {
    const unbound = await market({ bound: false });
    const none = await unbound.job.run();
    expect(none).toMatchObject({ accounts: 0, posted: 0, unavailable: 0, rejected: 0, errors: 0, errorClasses: [] });
    expect((none as { skippedNoBinding: number }).skippedNoBinding).toBeGreaterThanOrEqual(1); // every US account of the shared test database
    expect(unbound.factory.calls).toBe(1);
    expect(unbound.reads).toEqual([]);
    const noRef = await market({ noCard: true });
    expect(await noRef.job.run()).toMatchObject({ accounts: 0, posted: 0, errors: 0 });
    expect(noRef.reads).toEqual([]);
    expect(await noRef.rowsOf(noRef.accounts[0]!.accountId)).toEqual([]);
  });

  it('W6 a second run() while one is going answers skipped running, and the next run works', async () => {
    let open!: () => void;
    const m = await market({ gate: new Promise<void>((r) => (open = r)) });
    const first = m.job.run();
    for (let k = 0; k < 200 && m.reads.length === 0; k++) await new Promise((r) => setTimeout(r, 5));
    expect(m.reads.length).toBeGreaterThan(0);
    expect(await m.job.run()).toEqual({ skipped: 'running' });
    open();
    expect(await first).toMatchObject({ accounts: 1, posted: 1 });
    expect(await m.job.run()).toMatchObject({ accounts: 1, posted: 0 });
  });
});

// The one slice a test fails: the grid week that starts 2026-11-19 (the grid is the epoch's, so every run in these tests names it the same).
const BAD = '2026-11-19';
const badSlice = (i: { from: string }) => i.from.slice(0, 10) === BAD;

describe('T-1464: a slice the provider keeps failing becomes one staff case', () => {
  it('S10 three failed runs open no case; the 4th opens one, with ids and instants only', async () => {
    const m = await market();
    m.ctl.failIf = badSlice;
    const id = m.accounts[0]!.accountId;
    await m.runs(3);
    expect(await m.slices(id)).toEqual([`${BAD}:fail`, `${BAD}:fail`, `${BAD}:fail`]);
    expect(await m.cases(id)).toEqual([]);
    await m.runs(1);
    const [c, ...more] = await m.cases(id);
    expect(more).toEqual([]);
    expect(c!.payload).toEqual({ accountId: id, gridStart: `${BAD}T00:00:00.000Z`, runs: 4 });
    expect(c!.dedupe_key).toBe(`projection-authorization-unavailable:${id}:${BAD}T00:00:00.000Z:${NOW.toISOString()}`);
    // The other slices were read throughout: the authorization is recorded once.
    expect(await m.rowsOf(id)).toEqual(['1:authorized']);
  });

  it('S11 the same streak continuing after the case is resolved opens no second case', async () => {
    const m = await market();
    m.ctl.failIf = badSlice;
    const id = m.accounts[0]!.accountId;
    await m.runs(4);
    const [first] = await m.cases(id);
    await db.query(`update ops.case set status = 'resolved' where id = $1`, [first!.id]);
    await m.runs(3);
    expect((await m.cases(id)).map((c) => [c.id, c.status])).toEqual([[first!.id, 'resolved']]);
    expect(await m.slices(id)).toHaveLength(7);
  });

  it('S12 a success resets the streak: three more failures open nothing, the 4th opens a new case', async () => {
    const m = await market();
    const id = m.accounts[0]!.accountId;
    m.ctl.failIf = badSlice;
    await m.runs(4);
    expect(await m.cases(id)).toHaveLength(1);
    m.ctl.failIf = undefined;
    await m.runs(1);
    expect((await m.slices(id)).slice(-1)).toEqual([`${BAD}:ok`]);
    m.ctl.failIf = badSlice;
    await m.runs(3);
    expect(await m.cases(id)).toHaveLength(1);
    await m.runs(1);
    const all = await m.cases(id);
    expect(all).toHaveLength(2);
    expect(all[1]!.dedupe_key).not.toBe(all[0]!.dedupe_key);
    expect(all[1]!.payload).toMatchObject({ gridStart: `${BAD}T00:00:00.000Z`, runs: 4 });
  });

  it('S13 a run over 3 cards (15 slices) where at least half fail is an outage: no rows, no case, an existing streak is left as it was', async () => {
    const m = await market({ accounts: 3 });
    const id = m.accounts[0]!.accountId;
    m.ctl.failIf = (i) => badSlice(i) && i.cardRef === m.accounts[0]!.cardRef;
    await m.runs(3);
    expect(await m.slices(id)).toHaveLength(3);
    // Everything is down: 15 of 15 slices fail.
    m.ctl.failIf = undefined;
    for (const a of m.accounts) m.down.add(a.cardRef);
    const total = async () => (await Promise.all(m.accounts.map((a) => m.slices(a.accountId)))).flat().length;
    const before = await total();
    await m.runs(2);
    expect(await total()).toBe(before);
    expect(await m.cases(id)).toEqual([]);
    // The outage neither counted nor reset: the next failure of the slice is the streak's 4th.
    m.down.clear();
    m.ctl.failIf = (i) => badSlice(i) && i.cardRef === m.accounts[0]!.cardRef;
    await m.runs(1);
    expect(await m.cases(id)).toHaveLength(1);
    expect((await m.cases(id))[0]!.payload).toMatchObject({ runs: 4 });
  });

  it('S13 boundary: 7 of 15 slices failed records them, 8 of 15 is an outage', async () => {
    const m = await market({ accounts: 3 });
    const [a, b] = [m.accounts[0]!, m.accounts[1]!];
    m.down.add(a.cardRef); // every slice of card a (5)
    let two = 2;
    m.ctl.failIf = (i) => i.cardRef === b.cardRef && two-- > 0; // two slices of card b: 7 of 15
    await m.runs(1);
    expect(await m.slices(a.accountId)).toHaveLength(5);
    expect(await m.slices(b.accountId)).toHaveLength(2);
    two = 3; // 8 of 15
    await m.runs(1);
    expect(await m.slices(a.accountId)).toHaveLength(5);
    expect(await m.slices(b.accountId)).toHaveLength(2);
  });

  it('S14 a run over 1 card (5 slices) where some fail is not an outage: those failures are recorded, the others are not', async () => {
    const m = await market();
    const id = m.accounts[0]!.accountId;
    m.ctl.failIf = (i) => i.from.slice(0, 10) <= '2026-11-19'; // three slices of five
    await m.runs(1);
    expect(await m.slices(id)).toHaveLength(3);
    expect((await m.slices(id)).every((s) => s.endsWith(':fail'))).toBe(true);
    expect(await m.cases(id)).toEqual([]);
    expect(await m.rowsOf(id)).toEqual(['1:authorized']);
  });

  it('S15 a slice that never fails writes no rows; a slice that recovers writes one success row, once', async () => {
    const m = await market({ accounts: 2 });
    await m.runs(3);
    for (const a of m.accounts) expect(await m.slices(a.accountId)).toEqual([]);
    const id = m.accounts[0]!.accountId;
    m.ctl.failIf = (i) => badSlice(i) && i.cardRef === m.accounts[0]!.cardRef;
    await m.runs(2);
    m.ctl.failIf = undefined;
    await m.runs(3);
    expect(await m.slices(id)).toEqual([`${BAD}:fail`, `${BAD}:fail`, `${BAD}:ok`]);
    expect(await m.slices(m.accounts[1]!.accountId)).toEqual([]);
  });

  it('the case of each account is its own, and no payload holds a card ref', async () => {
    const m = await market({ accounts: 2 });
    m.ctl.failIf = badSlice;
    await m.runs(4);
    for (const a of m.accounts) {
      const [c] = await m.cases(a.accountId);
      expect(JSON.stringify(c!.payload)).not.toContain(a.cardRef);
    }
  });
});


describe('T-1466: each account is read through its home market member-card binding', () => {
  // A database of its own per test: the sweep reads every projection account, so another test's accounts would change the counts.
  let tdb: TestDatabase;
  beforeEach(async () => {
    tdb = await createTestDatabase();
  }, 60_000);
  afterEach(() => tdb.close());

  /** A member-card port over its own simulator that records every card ref it is asked to list. */
  const spied = () => {
    const sim = new MemberCardSimulator();
    const reads: string[] = [];
    const port: MemberCardPort = {
      freezeCard: (r, k) => sim.freezeCard(r, k),
      unfreezeCard: (r, k) => sim.unfreezeCard(r, k),
      closeCard: (r, k) => sim.closeCard(r, k),
      reportLost: (r, k) => sim.reportLost(r, k),
      reportStolen: (r, k) => sim.reportStolen(r, k),
      cardStatus: (r) => sim.cardStatus(r),
      authorizations: (i) => (reads.push(i.cardRef), sim.authorizations(i)),
    };
    return { sim, reads, port };
  };
  type Spy = ReturnType<typeof spied>;
  /** One per-diem account in `accountMarket` with a card on `spy`, its ref stored under `provider`. */
  const account = async (spy: Spy, provider: string, accountMarket: 'IL' | 'US') => {
    const chapter = `ch-b-${++n}`;
    const cardRef = spy.sim.addCard(chapter);
    const subjectId = uuidv7(T0);
    await linkRef(tdb, { entityType: PERDIEM_CARD_REF, entityId: subjectId, provider, externalId: cardRef });
    const accountId = await ensureAccount(tdb, { kind: 'per_diem', subjectId, accountRef: `d:${chapter}:1`, provider, currency: 'USD', market: accountMarket, now: T0 });
    spy.sim.authorize(cardRef, usd(1000), { at: T0.toISOString() });
    return { accountId, cardRef };
  };
  const jobOver = (bindings: Partial<Record<'IL' | 'US', { port: MemberCardPort; provider: string }>>) =>
    new ProjectionCardSweepJob({ db: tdb, flags: new StaticFlags(undefined, { 'ledger.projection': true, [PROJECTION_CARD_FLAG]: true }), bindingFor: (m) => bindings[m], clock: () => NOW });
  const rows = async (accountId: string) => (await tdb.query<{ status: string }>('select status from ledger.projection_authorization where account_id = $1', [accountId])).rows.length;

  it('B0 a worker booted for IL resolves a US member-card binding: the registry binds both markets, so no wiring is added', () => {
    // The worker builds its registry with no market (apps/worker/src/main.ts), and the Crowded override binds US and IL together (apps/api/src/registry.ts).
    const { registry } = createRegistry('sim', undefined, {
      memberAccount: { provider: 'crowded', baseUrl: 'https://crowded.test/api/v1', token: new Secret('b0-token-not-real'), hmacKey: new Secret('b0-hmac-key-not-real-0123456789-abcdef'), fetch: async () => { throw new Error('B0 makes no request'); } },
    });
    expect(registry.bindingFor('member-card', 'US')).toMatchObject({ provider: 'crowded' });
    // The worker does not depend on @zuz/adapters, so the adapter is named, not imported.
    expect((registry.resolve<object>('member-card', 'US')).constructor.name).toBe('CrowdedMemberCards');
    expect((registry.resolve<object>('member-card', 'IL')).constructor.name).toBe('CrowdedMemberCards');
  });

  it('B1 a US-market account is read through the US port; the IL port is never called for it', async () => {
    const il = spied();
    const us = spied();
    const a = await account(us, 'b1-us-prov', 'US');
    const r = await jobOver({ IL: { port: il.port, provider: 'b1-il-prov' }, US: { port: us.port, provider: 'b1-us-prov' } }).run();
    expect(r).toMatchObject({ accounts: 1, posted: 1, errors: 0, skippedNoBinding: 0 });
    expect(il.reads).toEqual([]);
    expect([...new Set(us.reads)]).toEqual([a.cardRef]);
    expect(await rows(a.accountId)).toBe(1);
  });

  it('B2 IL and US both bound under provider crowded as two port instances: each account is read only through its own market port', async () => {
    const il = spied();
    const us = spied();
    const ilAccount = await account(il, 'crowded', 'IL');
    const usAccount = await account(us, 'crowded', 'US');
    const r = await jobOver({ IL: { port: il.port, provider: 'crowded' }, US: { port: us.port, provider: 'crowded' } }).run();
    expect(r).toMatchObject({ accounts: 2, posted: 2, errors: 0, skippedNoBinding: 0 });
    expect([...new Set(il.reads)]).toEqual([ilAccount.cardRef]);
    expect([...new Set(us.reads)]).toEqual([usAccount.cardRef]);
    expect(il.reads).not.toContain(usAccount.cardRef);
    expect(us.reads).not.toContain(ilAccount.cardRef);
    expect([await rows(ilAccount.accountId), await rows(usAccount.accountId)]).toEqual([1, 1]);
  });

  it('B3 a market with no binding: its accounts are skipped and counted, the other markets are still read', async () => {
    const us = spied();
    const il = spied();
    const ilAccount = await account(il, 'b3-il-prov', 'IL');
    const usAccount = await account(us, 'b3-us-prov', 'US');
    const r = await jobOver({ US: { port: us.port, provider: 'b3-us-prov' } }).run();
    expect(r).toMatchObject({ accounts: 1, posted: 1, errors: 0, skippedNoBinding: 1 });
    expect(il.reads).toEqual([]);
    expect(await rows(ilAccount.accountId)).toBe(0);
    expect(await rows(usAccount.accountId)).toBe(1);
  });
});

describe('T-1468: a card whose sweep keeps throwing becomes one staff case', () => {
  /** Per account, what the stubbed `sweepCard` throws on the next run (absent: the real sweep). */
  const plan = new Map<string, unknown>();
  beforeEach(() => {
    plan.clear();
    const real = ProjectionCardService.prototype.sweepCard;
    vi.spyOn(ProjectionCardService.prototype, 'sweepCard').mockImplementation(async function (this: ProjectionCardService, i) {
      if (plan.has(i.accountId)) throw plan.get(i.accountId);
      return real.call(this, i);
    });
  });
  afterEach(() => vi.restoreAllMocks());

  const dbErr = () => new Error('connection to 10.1.2.3 lost');
  const featureOff = () => new DomainError('FEATURE_OFF', 'ledger.projection.cardAuthorizations is off');
  const errs = async (accountId: string) =>
    (await db.query<{ ok: boolean; error_class: string | null }>('select ok, error_class from ops.projection_card_error where account_id = $1 order by run_at, id', [accountId])).rows.map((r) => (r.ok ? 'ok' : `fail:${r.error_class}`));
  const failing = async (accountId: string) =>
    (await db.query<{ id: string; status: string; dedupe_key: string; payload: Record<string, unknown> }>(`select id, status, dedupe_key, payload from ops.case where kind = $1 and payload->>'accountId' = $2 order by opened_at, id`, [PROJECTION_AUTHORIZATION_FAILING_CASE, accountId])).rows;
  const total = async (m: Awaited<ReturnType<typeof market>>) => (await Promise.all(m.accounts.map((a) => errs(a.accountId)))).flat().length;

  it('E1 three runs of a database error open no case; the 4th opens one, with errorClass Error and ids only', async () => {
    const m = await market();
    const id = m.accounts[0]!.accountId;
    plan.set(id, dbErr());
    expect(await m.job.run()).toMatchObject({ accounts: 1, errors: 1, errorClasses: ['Error'] });
    m.ctl.now = new Date(m.ctl.now.getTime() + 6 * 60 * 60_000);
    await m.runs(2);
    expect(await errs(id)).toEqual(['fail:Error', 'fail:Error', 'fail:Error']);
    expect(await failing(id)).toEqual([]);
    await m.runs(1);
    const [c, ...more] = await failing(id);
    expect(more).toEqual([]);
    expect(c!.payload).toEqual({ accountId: id, runs: 4, errorClass: 'Error' });
    expect(c!.dedupe_key).toBe(`projection-authorization-failing:${id}:${NOW.toISOString()}`);
  });

  it('E2 the streak continuing after the case is resolved opens no second case', async () => {
    const m = await market();
    const id = m.accounts[0]!.accountId;
    plan.set(id, dbErr());
    await m.runs(4);
    const [first] = await failing(id);
    await db.query(`update ops.case set status = 'resolved' where id = $1`, [first!.id]);
    await m.runs(3);
    expect((await failing(id)).map((c) => [c.id, c.status])).toEqual([[first!.id, 'resolved']]);
    expect(await errs(id)).toHaveLength(7);
  });

  it('E3 a run where the card succeeds writes ok and ends the streak; four more failures open a new case', async () => {
    const m = await market();
    const id = m.accounts[0]!.accountId;
    plan.set(id, dbErr());
    await m.runs(4);
    expect(await failing(id)).toHaveLength(1);
    plan.delete(id);
    await m.runs(2);
    expect((await errs(id)).slice(4)).toEqual(['ok']);
    plan.set(id, dbErr());
    await m.runs(3);
    expect(await failing(id)).toHaveLength(1);
    await m.runs(1);
    const all = await failing(id);
    expect(all).toHaveLength(2);
    expect(all[1]!.dedupe_key).not.toBe(all[0]!.dedupe_key);
    expect(all[1]!.payload).toMatchObject({ runs: 4 });
  });

  it('E4 a systemic run (10 cards, 5 or more throwing) writes no rows and leaves streaks unchanged', async () => {
    const m = await market({ accounts: 10 });
    const id = m.accounts[0]!.accountId;
    plan.set(id, dbErr());
    await m.runs(3);
    expect(await errs(id)).toHaveLength(3);
    for (const a of m.accounts.slice(0, 5)) plan.set(a.accountId, dbErr());
    const before = await total(m);
    await m.runs(2);
    expect(await total(m)).toBe(before);
    expect(await failing(id)).toEqual([]);
    // The systemic runs neither counted nor reset: the next lone failure is the streak's 4th.
    plan.clear();
    plan.set(id, dbErr());
    await m.runs(1);
    expect((await failing(id))[0]!.payload).toMatchObject({ runs: 4 });
  });

  it('E4b the systemic boundary: 9 cards all throwing is not systemic; 10 with exactly 5 throwing is; thrown plus finished is the denominator', async () => {
    const nine = await market({ accounts: 9 });
    for (const a of nine.accounts) plan.set(a.accountId, dbErr());
    await nine.runs(1);
    expect(await total(nine)).toBe(9);
    plan.clear();
    const ten = await market({ accounts: 10 });
    for (const a of ten.accounts.slice(0, 5)) plan.set(a.accountId, dbErr());
    await ten.runs(1);
    expect(await total(ten)).toBe(0);
    plan.clear();
    // 4 of 10 throwing: 4 < 5, not systemic.
    const four = await market({ accounts: 10 });
    for (const a of four.accounts.slice(0, 4)) plan.set(a.accountId, dbErr());
    await four.runs(1);
    expect(await total(four)).toBe(4);
    plan.clear();
    // 5 FEATURE_OFF and 5 throwing: the FEATURE_OFF ones are in neither count, so 5 are attempted, fewer than 10: not systemic.
    const mixed = await market({ accounts: 10 });
    mixed.accounts.slice(0, 5).forEach((a) => plan.set(a.accountId, featureOff()));
    mixed.accounts.slice(5).forEach((a) => plan.set(a.accountId, dbErr()));
    await mixed.runs(1);
    expect(await total(mixed)).toBe(5);
  });

  it('E5 a card that throws FEATURE_OFF writes no row and does not break a streak', async () => {
    const m = await market();
    const id = m.accounts[0]!.accountId;
    plan.set(id, dbErr());
    await m.runs(3);
    plan.set(id, featureOff());
    await m.runs(1);
    expect(await errs(id)).toEqual(['fail:Error', 'fail:Error', 'fail:Error']);
    plan.set(id, dbErr());
    await m.runs(1);
    expect((await failing(id))[0]!.payload).toMatchObject({ runs: 4, errorClass: 'Error' });
  });

  it('E5b a streak of mixed classes (Error, Error, NOT_FOUND, Error) opens the case at run 4 with the latest class', async () => {
    const m = await market();
    const id = m.accounts[0]!.accountId;
    for (const e of [dbErr(), dbErr(), new DomainError('NOT_FOUND', 'no such thing'), dbErr()]) {
      plan.set(id, e);
      await m.runs(1);
    }
    expect(await errs(id)).toEqual(['fail:Error', 'fail:Error', 'fail:NOT_FOUND', 'fail:Error']);
    expect((await failing(id)).map((c) => c.payload)).toEqual([{ accountId: id, runs: 4, errorClass: 'Error' }]);
  });

  it('E5c the latest class of a streak that ends in a DomainError is that code', async () => {
    const m = await market();
    const id = m.accounts[0]!.accountId;
    for (const e of [dbErr(), dbErr(), dbErr(), new DomainError('NOT_FOUND', 'no such thing')]) {
      plan.set(id, e);
      await m.runs(1);
    }
    expect((await failing(id))[0]!.payload).toMatchObject({ errorClass: 'NOT_FOUND' });
  });

  it('E6 the payload and the rows hold no message text and no card ref, whatever is thrown', async () => {
    class PgError extends Error {}
    const m = await market({ accounts: 3 });
    const [a, b, c] = m.accounts;
    plan.set(a!.accountId, new PgError(`relation of card ${a!.cardRef} is corrupt`));
    plan.set(b!.accountId, new DomainError('NOT_FOUND', `card ${b!.cardRef} not found`));
    plan.set(c!.accountId, `a thrown string about ${c!.cardRef}`);
    await m.runs(4);
    for (const [x, cls] of [[a!, 'Error'], [b!, 'NOT_FOUND'], [c!, 'unknown']] as const) {
      const [k] = await failing(x.accountId);
      expect(k!.payload).toEqual({ accountId: x.accountId, runs: 4, errorClass: cls });
      expect(JSON.stringify([k, await errs(x.accountId)])).not.toMatch(new RegExp(`${x.cardRef}|corrupt|not found|thrown string`));
    }
  });
});
