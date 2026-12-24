// TST-PAY-012 the worker hosts `resumePerDiemMoves` (T-1323, REQ-PAY-012): a `market` job on the module's 5-minute cycle, keyed on the `member-account`
// binding and NOT on a flag (T-1163 RESUME FIRST). The body is the api's (T-1324); these tests cover the hosting: the table row, zeros with no
// binding and no bank call (T-1926: the send sweep still runs), a started move finished with BOTH flags off, the rotating cursor, a fault raised only after the cursor is kept, and the
// overlap guard. PGlite, the MemberAccountSimulator and the real TransferService; each test gets its own database because a pass reads every
// unfinished move of the market. Money asserts compare bigint.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '@zuz/api/app';
import { generateSigningKey } from '@zuz/api/auth/tokens';
import { StaticFlags } from '@zuz/api/billing/capabilities';
import { linkRef } from '@zuz/api/ops/external-ref';
import { getMarker } from '@zuz/api/ops/workflow-marker';
import { endHeldSend, SEND_NOTICE_MARKER } from '@zuz/api/wallet/per-diem-send-outcome';
import { createRegistry } from '@zuz/api/registry';
import { createTestDatabase, type TestDatabase } from '@zuz/api/test-db';
import { PERDIEM_ACCOUNT_REF } from '@zuz/api/wallet/member-accounts';
import { legKey, runPerDiemMove, type PerDiemMoveDeps } from '@zuz/api/wallet/per-diem-move';
import { MOVE_PAST_HORIZON_SQL, MOVE_RESUME_SQL } from '@zuz/api/wallet/per-diem-move-select';
import { TransferService } from '@zuz/api/transfers/service';
import { insertSend, mintSendIds, sendById } from '@zuz/api/wallet/per-diem-send-store';
import { DomainError, money, uuidv7 } from '@zuz/domain';
import { fixedClock, MemberAccountSimulator, type AdvanceableClock, type MemberAccountPort } from '@zuz/ports';
import { buildJobs, loadCatalogueConfig, pgRunLog } from '../jobs.ts';
import { noLock, Scheduler, type Job } from '../scheduler.ts';
import { PER_DIEM_MOVES_CYCLE_MS, PerDiemMovesJob, type PerDiemMovesCounts } from './per-diem-moves-job.ts';

const NOW = new Date('2026-12-08T09:00:00Z');
const MIN = 60_000;
const PROVIDER = 'crowded';
const usd = (minor: bigint) => money(minor, 'USD');
const at = (ms: number) => new Date(NOW.getTime() + ms);
const NO_NOTICES = { told: 0, dropped: 0, suppressed: 0, errors: 0 };
const NO_SENDS = { released: 0, started: 0, ended: 0, finished: 0, blocked: 0, errors: 0 };
const ZERO = { held: 0, settled: 0, failed: 0, pending: 0, stuck: 0, blocked: 0, pastHorizon: 0, errors: 0, sends: NO_SENDS, notices: NO_NOTICES };
/** What the sweep needs of the api's services; no case here gets as far as a release. */
const sweepDeps = {
  limits: { giveBack: async () => undefined },
  sends: { mayStart: async () => 'ok' as const },
  noticeGate: { send: async () => ({ action: 'sent' as const }) },
  identity: { findUser: async (partyId: string) => ({ partyId, phone: '+972500000000', status: 'active' as const, roles: [], createdAt: NOW.toISOString() }) },
};

/** A plain Error the leg driver passes through unwrapped (PerDiemLeg.portError only maps a MemberAccountError). */
class SimFault extends Error {
  override name = 'SimFault';
  code = 'SIM_FAULT';
}

class Sim extends MemberAccountSimulator {
  /** Throws a SimFault from this many `moveStatus` reads, naming a key and a ref the log must never carry. */
  failStatusReads = 0;
  /** The instance thrown last. */
  thrown: SimFault | undefined;
  override async moveStatus(ref: string) {
    if (this.failStatusReads > 0) {
      this.failStatusReads -= 1;
      this.thrown = new SimFault('failed for per-diem-move:abc:out on h:chap1:acct1');
      throw this.thrown;
    }
    return super.moveStatus(ref);
  }
}

let db: TestDatabase;
let sim: Sim;
let n = 0;
const homes = new Map<string, string>();
beforeEach(async () => {
  db = await createTestDatabase();
  sim = new Sim(fixedClock('2026-12-08T09:00:00Z') as AdvanceableClock);
}, 60_000);
afterEach(() => {
  vi.restoreAllMocks();
  return db.close();
});

/** A started move whose `out` leg is pending at the bank, the caller gone: the next pass finishes it. */
async function pendingMove(flags: StaticFlags, ageMs = -HOUR) {
  const k = ++n;
  const home = `h:chap${k}`;
  const inst = uuidv7(NOW);
  homes.set(inst, home);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [inst]);
  const mk = async (i: number) => {
    const id = uuidv7(NOW);
    await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [id, inst, uuidv7(NOW)]);
    const opened = await sim.openAccount({ subjectId: id, homeRef: home, owner: { firstName: 'Test', lastName: 'Owner', email: 'owner@example.test', mobile: `+1415556${String(1000 + k * 10 + i)}` } }, `open-${id}`);
    if (!('accountRef' in opened)) throw new Error('no account');
    await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: id, provider: PROVIDER, externalId: opened.accountRef });
    return { id, account: opened.accountRef };
  };
  const s = await mk(1);
  const r = await mk(2);
  sim.credit(s.account, usd(10_000n));
  const wf = `wf-${k}-${uuidv7(NOW)}`;
  sim.pendingPayment(legKey(wf, 'out'));
  const deps: PerDiemMoveDeps = { db, flags, transfers: new TransferService(db), port: sim, provider: PROVIDER, homeOf: async (i) => homes.get(i) };
  const started = await runPerDiemMove(deps, { workflowId: wf, senderEnrolmentId: s.id, recipientEnrolmentId: r.id, amount: usd(2_500n) }, at(ageMs));
  expect(started.status).toBe('pending');
  return { wf, sender: s, recipient: r };
}
const HOUR = 60 * MIN;
const states = async (wf: string) => (await db.query<{ idempotency_key: string; state: string }>(`select idempotency_key, state from ops.transfer where idempotency_key like $1 order by idempotency_key`, [`${wf}:%`])).rows.map((r) => [r.idempotency_key.split(':').pop(), r.state]);
const bal = async (acct: string) => (await sim.account(acct)).balance.minor;
const journals = async () => Number((await db.query<{ n: string }>(`select count(*) as n from ledger.journal`)).rows[0]!.n);
const homeOf = async (i: string) => homes.get(i);
const jobOf = (o: { flags?: StaticFlags; bound?: boolean; limit?: number } = {}) =>
  new PerDiemMovesJob({
    ...sweepDeps,
    db,
    flags: o.flags ?? new StaticFlags(undefined, {}),
    port: () => (o.bound === false ? undefined : (sim as MemberAccountPort)),
    provider: () => PROVIDER,
    transfers: new TransferService(db),
    homeOf,
    clock: () => at(6 * MIN),
    ...(o.limit !== undefined ? { limit: o.limit } : {}),
  });
/** A first leg of someone else's, written as PerDiemLeg would: a pass can only block it (bad note), never drive it. */
async function blockedMove(ageMs: number) {
  const svc = new TransferService(db);
  const t = await svc.create({ idempotencyKey: legKey(`blocked-${uuidv7(NOW)}`, 'out'), kind: 'p2p', fromPartyId: uuidv7(NOW), amount: usd(2_500n), note: 'pdm1:garbage' }, at(ageMs));
  await svc.apply(t.id, 'submit', at(ageMs));
}

describe('the per-diem-moves job in the table (T-1323)', () => {
  it('is a `market` job on the module\'s own 5-minute cycle', async () => {
    const clock = fixedClock('2026-12-08T09:00:00Z') as AdvanceableClock;
    const built = createRegistry('sim', clock);
    const app = createApp({ db, registry: built.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW });
    const jobs = buildJobs({ app, db, registry: built.registry, market: 'IL', clock: () => NOW, runs: pgRunLog(db), catalogue: loadCatalogueConfig() });
    expect(PER_DIEM_MOVES_CYCLE_MS).toBe(5 * 60_000);
    expect(jobs.find((j) => j.name === 'per-diem-moves')).toMatchObject({ name: 'per-diem-moves', scope: 'market', everyMs: PER_DIEM_MOVES_CYCLE_MS });
  });
});

describe('keyed on the binding, not on a flag (T-1323)', () => {
  it('with no binding it returns zeros, does not throw, reads no move and calls no bank, however often it runs', async () => {
    const queries = vi.spyOn(db, 'query');
    const job = jobOf({ bound: false });
    for (let i = 0; i < 3; i++) await expect(job.run()).resolves.toEqual(ZERO);
    const read = queries.mock.calls.map((c) => c[0]);
    expect(read.length).toBe(9);
    expect(read.every((q) => q.includes('from ops.per_diem_send'))).toBe(true);
  });

  it('with the simulator bound and BOTH flags off, a move whose out leg was pending and now answers sent is finished: both legs settled, no ledger journal, money moved once', async () => {
    const flags = new StaticFlags(undefined, { 'p2p.enabled': false, 'wallet.perDiem': false });
    const m = await pendingMove(new StaticFlags(undefined, { 'p2p.enabled': true, 'wallet.perDiem': true }));
    const journalsBefore = await journals();
    await expect(jobOf({ flags }).run()).resolves.toEqual({ ...ZERO, settled: 1 });
    expect(await states(m.wf)).toEqual([['in', 'settled'], ['out', 'settled']]);
    expect(await journals()).toBe(journalsBefore);
    expect(await bal(m.sender.account)).toBe(7_500n);
    expect(await bal(m.recipient.account)).toBe(2_500n);
    await expect(jobOf({ flags }).run()).resolves.toEqual(ZERO);
    expect(await bal(m.recipient.account)).toBe(2_500n);
  });
});

describe('the rotating cursor (T-1323)', () => {
  it('with three blocked moves and a limit of 2, the second run starts after the first run\'s page and the third wraps to the oldest', async () => {
    for (let i = 0; i < 3; i++) await blockedMove(-i * MIN - 10 * MIN);
    const job = jobOf({ limit: 2 });
    await expect(job.run()).resolves.toEqual({ ...ZERO, blocked: 2 });
    await expect(job.run()).resolves.toEqual({ ...ZERO, blocked: 1 });
    await expect(job.run()).resolves.toEqual({ ...ZERO, blocked: 2 });
  });

  it('a fault is raised only after `next` is stored: the rejection is the returned fault (not the selection), and the next run starts after that page and still goes', async () => {
    const flags = new StaticFlags(undefined, { 'p2p.enabled': true, 'wallet.perDiem': true });
    const a = await pendingMove(flags, -2 * HOUR);
    const b = await pendingMove(flags, -HOUR);
    const job = jobOf({ flags, limit: 1 });
    const orig = db.query.bind(db);
    const selection: string[] = [];
    vi.spyOn(db, 'query').mockImplementation((async (sql: string, params?: unknown[]) => {
      const r = await orig(sql, params);
      if (sql === MOVE_RESUME_SQL) selection.push('resolved');
      return r;
    }) as typeof db.query);
    sim.failStatusReads = 1;
    const first = await job.run().then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(first).toBe(sim.thrown);
    expect(first).toBeInstanceOf(SimFault);
    expect(first).not.toBeInstanceOf(DomainError);
    expect((first as SimFault).code).toBe('SIM_FAULT');
    // The selection of run 1 resolved: the rejection came from a returned fault, not from the selection.
    expect(selection).toEqual(['resolved']);
    expect(await bal(a.recipient.account)).toBe(0n);
    // Had the cursor not been kept, this run would read A again.
    await expect(job.run()).resolves.toEqual({ ...ZERO, settled: 1 });
    expect(await bal(b.recipient.account)).toBe(2_500n);
    expect(await bal(a.recipient.account)).toBe(0n);
  });

  it('a past-horizon read that fails on every run does not strand the moves beyond page 1: run 2 blocks the third move', async () => {
    for (let i = 0; i < 3; i++) await blockedMove(-i * MIN - 10 * MIN);
    const boom = new Error('past horizon read failed');
    const orig = db.query.bind(db);
    vi.spyOn(db, 'query').mockImplementation(((sql: string, params?: unknown[]) => (sql === MOVE_PAST_HORIZON_SQL ? Promise.reject(boom) : orig(sql, params))) as typeof db.query);
    const blockedCases = async () => Number((await db.query<{ n: string }>(`select count(*) as n from ops.case where kind = 'per_diem_move_resume_blocked'`)).rows[0]!.n);
    const job = jobOf({ limit: 2 });
    await expect(job.run()).rejects.toBe(boom);
    expect(await blockedCases()).toBe(2);
    await expect(job.run()).rejects.toBe(boom);
    expect(await blockedCases()).toBe(3);
    const keys = (await db.query<{ dedupe_key: string }>(`select dedupe_key from ops.case where kind = 'per_diem_move_resume_blocked'`)).rows.map((r) => r.dedupe_key);
    expect(new Set(keys).size).toBe(3);
  });

  it('a throw of the selection itself leaves the cursor where it was', async () => {
    for (let i = 0; i < 3; i++) await blockedMove(-i * MIN - 10 * MIN);
    const job = jobOf({ limit: 2 });
    await job.run();
    const orig = db.query.bind(db);
    vi.spyOn(db, 'query').mockImplementationOnce((() => Promise.reject(new Error('boom select'))) as typeof db.query);
    await expect(job.run()).rejects.toThrow('boom select');
    vi.restoreAllMocks();
    vi.spyOn(db, 'query').mockImplementation(orig as typeof db.query);
    await expect(job.run()).resolves.toEqual({ ...ZERO, blocked: 1 });
  });
});

describe('the overlap guard (T-1323)', () => {
  it('a call that arrives while a run is going answers `skipped` and does no work', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    const orig = db.query.bind(db);
    // The first read of the pass waits on the gate, so the second call arrives mid-run.
    vi.spyOn(db, 'query').mockImplementation((async (sql: string, params?: unknown[]) => {
      await gate;
      return orig(sql, params);
    }) as typeof db.query);
    const job = new PerDiemMovesJob({
      ...sweepDeps,
      db,
      flags: new StaticFlags(undefined, {}),
      port: () => {
        calls += 1;
        return sim as MemberAccountPort;
      },
      provider: () => PROVIDER,
      transfers: new TransferService(db),
      homeOf,
      clock: () => NOW,
    });
    const first = job.run();
    await expect(job.run()).resolves.toEqual({ skipped: 'running' });
    release();
    await first;
    expect(calls).toBe(1);
    await job.run();
    expect(calls).toBe(2);
  });
});

describe('under the scheduler (T-1323)', () => {
  beforeEach(() => vi.useFakeTimers({ now: 0 }));
  afterEach(() => vi.useRealTimers());

  it('a failed run is logged without a key or ref, and the next run still goes', async () => {
    let calls = 0;
    const job = new PerDiemMovesJob({
      ...sweepDeps,
      db,
      flags: new StaticFlags(undefined, {}),
      port: () => {
        calls += 1;
        if (calls === 1) throw Object.assign(new Error('failed for per-diem-move:abc:out on h:chap1:acct1'), { code: 'PROVIDER_UNAVAILABLE' });
        return undefined;
      },
      provider: () => PROVIDER,
      transfers: new TransferService(db),
      homeOf,
    });
    const table: Job = { name: 'per-diem-moves', scope: 'market', everyMs: PER_DIEM_MOVES_CYCLE_MS, run: () => job.run() };
    const lines: string[] = [];
    const s = new Scheduler([table], noLock, (event, fields) => lines.push(`${event} ${JSON.stringify(fields)}`));
    s.start();
    await vi.advanceTimersByTimeAsync(PER_DIEM_MOVES_CYCLE_MS);
    await s.stop();
    expect(calls).toBe(2);
    expect(lines[0]).toMatch(/^job_failed /);
    expect(lines.join('\n')).not.toMatch(/per-diem-move:|h:chap|acct1/);
    expect(lines[1]).toMatch(/^job_ran /);
  });

  it('a returned fault is logged by class and code only, and the next run still goes on from the kept cursor', async () => {
    const flags = new StaticFlags(undefined, { 'p2p.enabled': true, 'wallet.perDiem': true });
    const a = await pendingMove(flags, -2 * HOUR);
    const b = await pendingMove(flags, -HOUR);
    const job = jobOf({ flags, limit: 1 });
    sim.failStatusReads = 1;
    const table: Job = { name: 'per-diem-moves', scope: 'market', everyMs: PER_DIEM_MOVES_CYCLE_MS, run: () => job.run() };
    const lines: string[] = [];
    const s = new Scheduler([table], noLock, (event, fields) => lines.push(`${event} ${JSON.stringify(fields)}`));
    s.start();
    await vi.advanceTimersByTimeAsync(PER_DIEM_MOVES_CYCLE_MS);
    await s.stop();
    expect(lines[0]).toMatch(/^job_failed /);
    const failed = JSON.parse(lines[0]!.slice('job_failed '.length)) as Record<string, unknown>;
    expect(Object.keys(failed).sort()).toEqual(['code', 'error', 'job', 'ms']);
    expect(failed).toMatchObject({ job: 'per-diem-moves', error: 'SimFault', code: 'SIM_FAULT' });
    expect(lines.join('\n')).not.toMatch(/per-diem-move:|h:chap|acct1/);
    expect(lines.join('\n')).not.toContain(a.sender.account);
    expect(lines[1]).toMatch(/^job_ran /);
    expect(await bal(b.recipient.account)).toBe(2_500n);
    expect(await bal(a.recipient.account)).toBe(0n);
  });
});

describe('the send sweep in the run (T-1926)', () => {
  /** A `started` send with no leg, long past due: the sweep ends it with no bank call, so its end shows that the sweep ran. */
  async function lateSend() {
    return db.transaction((tx) =>
      insertSend(tx, mintSendIds(at(-48 * HOUR)), {
        fromPartyId: uuidv7(NOW), idempotencyKey: `key-${uuidv7(NOW)}`, senderEnrolmentId: uuidv7(NOW), recipientEnrolmentId: uuidv7(NOW), toPartyId: uuidv7(NOW),
        amount: usd(2_500n), market: 'IL', state: 'started', now: at(-48 * HOUR),
      }),
    );
  }
  const stateOf = async (id: string) => (await sendById(db, id))!.state;
  const flags = () => new StaticFlags(undefined, { 'p2p.enabled': true, 'wallet.perDiem': true });
  const told = (id: string) => getMarker(db, SEND_NOTICE_MARKER, id);

  it('the notice cursor is kept from run to run and wraps: a row that is never marked holds no page and is read again', async () => {
    const ended = async (ageMs: number) => {
      const s = await db.transaction((tx) =>
        insertSend(tx, mintSendIds(at(ageMs)), {
          fromPartyId: uuidv7(NOW), idempotencyKey: `key-${uuidv7(NOW)}`, senderEnrolmentId: uuidv7(NOW), recipientEnrolmentId: uuidv7(NOW), toPartyId: uuidv7(NOW),
          amount: usd(2_500n), market: 'IL', state: 'held', holdReleasesAt: at(HOUR), now: at(ageMs),
        }),
      );
      expect(await endHeldSend({ db, limits: sweepDeps.limits }, s.id, 'failed', 'NOT_SENT', at(ageMs))).toBe(true);
      return s;
    };
    const first = await ended(-2 * HOUR);
    const second = await ended(-HOUR);
    const closed = new Set([first.fromPartyId]);
    const identity: typeof sweepDeps.identity = { findUser: async (partyId) => ({ ...(await sweepDeps.identity.findUser(partyId)), ...(closed.has(partyId) ? { status: 'closed' as never } : {}) }) };
    const job = new PerDiemMovesJob({ ...sweepDeps, identity, db, flags: flags(), port: () => undefined, provider: () => PROVIDER, transfers: new TransferService(db), homeOf, clock: () => at(6 * MIN), limit: 1 });
    const counts = async () => ((await job.run()) as PerDiemMovesCounts).notices.told;
    expect(await counts()).toBe(0);
    // Without the kept cursor this run would read the first row again.
    expect(await counts()).toBe(1);
    expect(await told(second.id)).toBe('sent');
    closed.clear();
    // The page after the second row is empty, so the next run starts from the oldest again.
    expect(await counts()).toBe(0);
    expect(await counts()).toBe(1);
    expect(await told(first.id)).toBe('sent');
  });

  it('an error of the notices is raised after the sweep ran', async () => {
    const s = await lateSend();
    const boom = new Error('gate down');
    const job = new PerDiemMovesJob({ ...sweepDeps, noticeGate: { send: () => Promise.reject(boom) }, db, flags: flags(), port: () => undefined, provider: () => PROVIDER, transfers: new TransferService(db), homeOf, clock: () => at(6 * MIN) });
    await expect(job.run()).rejects.toBe(boom);
    expect(await stateOf(s.id)).toBe('failed');
    expect(await told(s.id)).toBeUndefined();
  });

  it('with no binding a late send is still ended', async () => {
    const s = await lateSend();
    // The notice runs after the sweep: the end this run records is told by it.
    await expect(jobOf({ bound: false }).run()).resolves.toEqual({ ...ZERO, sends: { ...NO_SENDS, ended: 1 }, notices: { ...NO_NOTICES, told: 1 } });
    expect(await stateOf(s.id)).toBe('failed');
  });

  it('runs when the resume returns a fault, which is still raised, with the resume cursor kept', async () => {
    const on = flags();
    const a = await pendingMove(on, -2 * HOUR);
    const b = await pendingMove(on, -HOUR);
    const s = await lateSend();
    const job = jobOf({ flags: on, limit: 1 });
    sim.failStatusReads = 1;
    await expect(job.run()).rejects.toBeInstanceOf(SimFault);
    expect(await stateOf(s.id)).toBe('failed');
    expect(await told(s.id)).toBe('sent');
    await expect(job.run()).resolves.toEqual({ ...ZERO, settled: 1 });
    expect([await bal(a.recipient.account), await bal(b.recipient.account)]).toEqual([0n, 2_500n]);
  });

  it('runs when the resume selection throws, and that error is still raised', async () => {
    const s = await lateSend();
    const orig = db.query.bind(db);
    const boom = new Error('boom select');
    vi.spyOn(db, 'query').mockImplementation(((sql: string, params?: unknown[]) => (sql === MOVE_RESUME_SQL ? Promise.reject(boom) : orig(sql, params))) as typeof db.query);
    await expect(jobOf().run()).rejects.toBe(boom);
    expect(await stateOf(s.id)).toBe('failed');
    expect(await told(s.id)).toBe('sent');
  });

  it('an error in the sweep does not lose the resume cursor, and the sweep keeps its own', async () => {
    for (let i = 0; i < 3; i++) await blockedMove(-i * MIN - 10 * MIN);
    const first = await lateSend();
    const second = await lateSend();
    const job = jobOf({ limit: 1 });
    const boom = new Error('boom send');
    const orig = db.query.bind(db);
    // The end of a send locks its row in a transaction; the first one fails.
    const tx = db.transaction.bind(db);
    let failed = false;
    vi.spyOn(db, 'transaction').mockImplementation(((fn: Parameters<typeof tx>[0]) =>
      tx((c) => fn({ query: (sql, params) => (!failed && sql.startsWith('update ops.per_diem_send') ? ((failed = true), Promise.reject(boom)) : c.query(sql, params)) }))) as typeof db.transaction);
    const seen: unknown[] = [];
    vi.spyOn(db, 'query').mockImplementation((async (sql: string, params?: unknown[]) => {
      if (sql === MOVE_RESUME_SQL) seen.push(params?.[4]);
      return orig(sql, params);
    }) as typeof db.query);
    await expect(job.run()).rejects.toBe(boom);
    await expect(job.run()).resolves.toEqual({ ...ZERO, blocked: 1, sends: { ...NO_SENDS, ended: 1 }, notices: { ...NO_NOTICES, told: 1 } });
    // The second resume started after the first page, and the second sweep after the row that failed.
    expect(seen[1]).not.toBe(seen[0]);
    const states = [await stateOf(first.id), await stateOf(second.id)].sort();
    expect(states).toEqual(['failed', 'started']);
  });
});
