// TST-CRD-005 the worker hosts the card-authorization sweep (T-1459, REQ-CRD-005, REQ-LED-003): a `club` job (T-1463) on a 6-hour cycle, the port resolved WHEN the job
// runs, off with `ledger.projection` or `ledger.projection.cardAuthorizations`. The sweep body is ProjectionCardService.sweepCard (apps/api); these tests cover the hosting:
// the flags, one row per change across runs and one account's failure not stopping the others and a US-market account swept by this worker (the binding and overlap tests are T-1462, built below).
// T-1464 (S10 to S15): a slice that keeps failing is recorded per run (insert-only ops.projection_slice_failure) and, at the 4th failed run in a row, opens one staff case; a run that is
// an outage (at least 10 slices read and at least half failed) writes nothing at all.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PERDIEM_CARD_REF } from '@zuz/api/cards/per-diem-card';
import { StaticFlags } from '@zuz/api/billing/capabilities';
import { ensureAccount } from '@zuz/api/ledger/projection';
import { PROJECTION_AUTHORIZATION_UNAVAILABLE_CASE, PROJECTION_CARD_FLAG } from '@zuz/api/ledger/projection-cards';
import { linkRef } from '@zuz/api/ops/external-ref';
import { createTestDatabase, type TestDatabase } from '@zuz/api/test-db';
import { money, uuidv7 } from '@zuz/domain';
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
    port: () => ((factory.calls += 1), o.bound === false ? undefined : port),
    provider: () => provider,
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
    expect(await unbound.job.run()).toEqual({ accounts: 0, posted: 0, unavailable: 0, rejected: 0, errors: 0, errorClasses: [] });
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

