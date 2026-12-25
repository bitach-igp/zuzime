// TST-INS-029 the worker hosts the allowance clean-up (T-1294, REQ-INS-029): a `market` job on the module's 5-minute cycle that runs the orphan-leg
// sweep (T-1296) and then the pending-payment resume (T-1289), off with `wallet.perDiem`. The bodies are the api's; these tests cover the hosting:
// the table row, the lazy resolution, no vendor call with the flag off, zeros with no binding, a pending payment paid and an orphan leg recorded
// by one run, both passes running when one throws, and a failed run that does not stop the next. Money asserts compare bigint.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, type App } from '@zuz/api/app';
import { generateSigningKey } from '@zuz/api/auth/tokens';
import { StaticFlags } from '@zuz/api/billing/capabilities';
import { ALLOWANCE_ATTEMPT_STALE_MS, LATE_LEG_CASE, PostgresAllowanceActivities, RAIL_KIND, STARTED_KIND } from '@zuz/api/institutions/allowance/activities';
import { transferKey, workflowId } from '@zuz/api/institutions/allowance/workflow';
import { linkRef } from '@zuz/api/ops/external-ref';
import { putMarker } from '@zuz/api/ops/workflow-marker';
import { createRegistry } from '@zuz/api/registry';
import { createTestDatabase, type TestDatabase } from '@zuz/api/test-db';
import { decideKyb } from '@zuz/api/test-institution';
import { PERDIEM_ACCOUNT_REF } from '@zuz/api/wallet/member-accounts';
import { creditPerDiem } from '@zuz/api/wallet/per-diem-credit';
import { perDiemHome } from '@zuz/api/wallet/per-diem-home';
import { money, uuidv7 } from '@zuz/domain';
import { fixedClock, MemberAccountSimulator, type AdvanceableClock, type MemberAccountPort, type MoveInput, type MoveResult } from '@zuz/ports';
import { buildJobs, loadCatalogueConfig, pgRunLog } from '../jobs.ts';
import { noLock, Scheduler, type Job } from '../scheduler.ts';
import { ALLOWANCE_PENDING_CYCLE_MS, AllowancePendingJob } from './allowance-pending-job.ts';

const NOW = new Date('2026-12-08T08:00:00Z');
const HOUR = 60 * 60_000;
const AGO = (ms: number) => new Date(NOW.getTime() - ms);
const DATE = '2026-12-10';
const usd = (n: bigint) => money(n, 'USD');
const ZERO = { recorded: 0, blocked: 0, paid: 0, failed: 0, notSent: 0, pending: 0, closed: 0 };

class Bank extends MemberAccountSimulator {
  calls = 0;
  override async move(input: MoveInput, key: string): Promise<MoveResult> {
    this.calls += 1;
    return super.move(input, key);
  }
  override async moveStatus(ref: string) {
    this.calls += 1;
    return super.moveStatus(ref);
  }
}

let db: TestDatabase;
let n = 0;
let shared: { bank: Bank; built: ReturnType<typeof createRegistry> } | undefined;
beforeAll(async () => {
  db = await createTestDatabase();
}, 60_000);
afterAll(() => db.close());
// A run reads every pending row and every old leg in the database, so a test starts with none left over from another one.
beforeEach(async () => {
  await db.query(`update org.allowance_payment set status = 'failed', error = 'residue' where status = 'pending'`);
  await db.query(`update org.allowance_run set status = 'failed' where status = 'running'`);
  await db.query(`update ops.transfer set created_at = 'infinity' where kind = 'allowance' and note like 'pda1:%'`);
});

/**
 * A market whose registry binds `member-account` to a counting simulator, with `wallet.perDiem` on until a test flips it. The bound markets share ONE
 * registry and bank: the US-banking simulator hands out entity refs from a counter that would collide in the shared database, and the per-diem
 * provider must be the one that banks the institution (`perDiemHome`), so a market is bound once under the provider name the simulator banking uses.
 */
async function market(o: { bound?: boolean }) {
  const PROVIDER = 'simulator';
  const bound = o.bound ?? true;
  if (bound && !shared) {
    const clock = fixedClock('2026-12-08T08:00:00Z') as AdvanceableClock;
    const b = new Bank(clock);
    const r = createRegistry('sim', clock);
    r.registry.register('member-account', PROVIDER, () => b as MemberAccountPort);
    r.registry.bind({ capability: 'member-account', market: 'IL', provider: PROVIDER, mode: 'sim' });
    shared = { bank: b, built: r };
  }
  const bank = shared?.bank ?? new Bank(fixedClock('2026-12-08T08:00:00Z') as AdvanceableClock);
  const built = bound ? shared!.built : createRegistry('sim', fixedClock('2026-12-08T08:00:00Z') as AdvanceableClock);
  // `on.perDiem` is flipped after the setup, so a test of the flag off still has its school, student and leg.
  const on = { perDiem: true };
  const flags = { isOn: async (k: string) => k === 'institutions.usBanking' || (k === 'wallet.perDiem' && on.perDiem), keys: () => ['wallet.perDiem'] } as unknown as StaticFlags;
  const app: App = createApp({ db, registry: built.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags });
  const jobs = buildJobs({ app, db, registry: built.registry, market: 'IL', clock: () => NOW, runs: pgRunLog(db), catalogue: loadCatalogueConfig() });
  const job = jobs.find((j) => j.name === 'allowance-pending');
  const s = app.services;
  const payments = new PostgresAllowanceActivities(db, s.ledger, s.accounts, s.approvals, s.transfers, s.institutionCredit, () => NOW);
  const homeOf = perDiemHome({ banking: s.usBanking, kyb: s.kybGate, provider: PROVIDER });
  const creditDeps = { db, flags, transfers: s.transfers, port: bank as MemberAccountPort, provider: PROVIDER, homeOf, payments };

  /** An approved institution with its own US banking home, a weekly schedule, and a funded home chapter. */
  const school = async () => {
    const id = uuidv7(NOW);
    await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [id]);
    await decideKyb(db, id);
    await s.usBanking.link(id, uuidv7(NOW), { holder: 'institution', usEntity: { legalName: `ent_ok Friends ${++n}`, ein: `12-${String(3000000 + ++n)}` } }, `own-link-${n}-0001`, '198.51.100.4', NOW);
    const ref = (await s.usBanking.account(id))!.ref!;
    await s.usBanking.onProviderApplication(ref, built.simulators.simulators['institution-banking'].decide(ref), NOW);
    const home = `h:${ref}`;
    bank.fundHome(home, usd(100_000n));
    const scheduleId = uuidv7();
    await db.query(`insert into org.allowance_schedule (id, institution_id, name, amount_minor, currency, cadence, member_filter, created_by) values ($1, $2, 'Weekly', 2500, 'USD', 'weekly', '[]', $3)`, [scheduleId, id, uuidv7()]);
    const wf = workflowId(scheduleId, DATE);
    // The run as a crashed attempt left it: one attempt started, the per-diem rail chosen.
    await db.query(`insert into org.allowance_run (workflow_id, schedule_id, run_date, status, member_count, total_minor, currency, failures, started_at) values ($1, $2, $3, 'running', 1, 2500, 'USD', 0, $4)`, [wf, scheduleId, DATE, AGO(5 * HOUR)]);
    await putMarker(db, { kind: RAIL_KIND, subjectId: scheduleId, seq: Math.floor(Date.parse(`${DATE}T00:00:00Z`) / 86_400_000), value: 'per_diem' });
    await putMarker(db, { kind: STARTED_KIND(DATE), subjectId: scheduleId, seq: 0, value: String(AGO(5 * HOUR).getTime()) });
    return { id, scheduleId, home, wf };
  };
  const student = async (sc: { id: string; home: string; wf: string }) => {
    const party = uuidv7(NOW);
    const enrolment = uuidv7(NOW);
    await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [enrolment, sc.id, party]);
    const opened = await bank.openAccount({ subjectId: enrolment, homeRef: sc.home, owner: { firstName: 'Test', lastName: 'Owner', email: 'owner@example.test', mobile: `+1415557${String(1000 + ++n)}` } }, `open-${enrolment}`);
    if (!('accountRef' in opened)) throw new Error('no account');
    await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolment, provider: PROVIDER, externalId: opened.accountRef });
    return { party, enrolment, key: transferKey(sc.wf, party), accountRef: opened.accountRef };
  };
  /** The leg a crashed attempt created and sent (pending at the bank), created at `at`. */
  const leg = async (st: { key: string; enrolment: string }, at: Date) => {
    bank.pendingPayment(st.key);
    return creditPerDiem(creditDeps, { key: st.key, enrolmentId: st.enrolment, amount: usd(2_500n) }, at);
  };
  const row = async (wf: string, party: string) => (await db.query<{ status: string; error: string | null }>('select status, error from org.allowance_payment where workflow_id = $1 and member_party_id = $2', [wf, party])).rows[0];
  const balance = async (accountRef: string) => (await bank.account(accountRef)).balance.minor;
  return { on, bank, app, job, jobs, built, payments, homeOf, school, student, leg, row, balance, PROVIDER, flags };
}

/** The reads of the per-diem passes: the pending rows, and the legs with no row. The ledger passes (T-2176) and the fee pass (T-2104) read whatever the flag and the binding say. */
const perDiemReads = (calls: readonly (readonly unknown[])[]) => calls.filter(([sql]) => /ap\.status = 'pending'|t\.note like/.test(String(sql)));

describe('the allowance-pending job in the table (T-1294)', () => {
  it('is a `market` job on the module\'s own 5-minute cycle', async () => {
    const m = await market({});
    expect(ALLOWANCE_PENDING_CYCLE_MS).toBe(5 * 60_000);
    expect(m.job).toMatchObject({ name: 'allowance-pending', scope: 'market', everyMs: ALLOWANCE_PENDING_CYCLE_MS });
  });

  it('with `wallet.perDiem` off it resolves no binding, reads no per-diem row and makes no vendor call, however often it runs', async () => {
    const m = await market({});
    const sc = await m.school();
    const st = await m.student(sc);
    await m.leg(st, AGO(2 * HOUR));
    await m.payments.recordPayment(sc.wf, st.party, st.key, 'pending', 1);
    m.on.perDiem = false;
    const calls = m.bank.calls;
    const resolved = vi.spyOn(m.built.registry, 'resolve');
    const bound = vi.spyOn(m.built.registry, 'bindingFor');
    const queries = vi.spyOn(db, 'query');
    for (let i = 0; i < 3; i++) await expect(m.job!.run()).resolves.toEqual(ZERO);
    expect(resolved).not.toHaveBeenCalled();
    expect(bound).not.toHaveBeenCalled();
    expect(perDiemReads(queries.mock.calls)).toEqual([]);
    expect(m.bank.calls).toBe(calls);
    expect((await m.row(sc.wf, st.party))?.status).toBe('pending');
    vi.restoreAllMocks();
  });

  it('with the flag on and no per-diem binding it returns zeros, does not throw, and reads no per-diem row', async () => {
    const m = await market({ bound: false });
    expect(m.built.registry.bindingFor('member-account', 'IL')).toBeUndefined();
    const queries = vi.spyOn(db, 'query');
    await expect(m.job!.run()).resolves.toEqual(ZERO);
    expect(perDiemReads(queries.mock.calls)).toEqual([]);
    vi.restoreAllMocks();
  });
});

describe('with the flag on and the simulator bound (T-1294)', () => {
  it('a pending payment whose leg now answers sent is paid after one run, the money moved once, and a second run changes nothing', async () => {
    const m = await market({});
    const sc = await m.school();
    const st = await m.student(sc);
    expect((await m.leg(st, AGO(10 * 60_000))).status).toBe('pending');
    await m.payments.recordPayment(sc.wf, st.party, st.key, 'pending', 1);
    expect((await m.row(sc.wf, st.party))?.status).toBe('pending');
    await expect(m.job!.run()).resolves.toEqual({ ...ZERO, paid: 1 });
    expect((await m.row(sc.wf, st.party))?.status).toBe('paid');
    expect(await m.balance(st.accountRef)).toBe(2_500n);
    const calls = m.bank.calls;
    await expect(m.job!.run()).resolves.toEqual(ZERO);
    expect(await m.balance(st.accountRef)).toBe(2_500n);
    expect(m.bank.calls).toBe(calls);
  });

  it('an orphan leg older than an hour gets its row and its case in the same run, and the resume then settles that row', async () => {
    const m = await market({});
    const sc = await m.school();
    const st = await m.student(sc);
    await m.leg(st, AGO(2 * HOUR));
    expect(await m.row(sc.wf, st.party)).toBeUndefined();
    await expect(m.job!.run()).resolves.toEqual({ ...ZERO, recorded: 1, paid: 1 });
    expect((await m.row(sc.wf, st.party))?.status).toBe('paid');
    const cases = await db.query(`select 1 from ops.case where kind = $1 and payload->>'workflowId' = $2`, [LATE_LEG_CASE, sc.wf]);
    expect(cases.rowCount).toBe(1);
    expect(await m.balance(st.accountRef)).toBe(2_500n);
  });

  it('a leg inside the stale age is left alone', async () => {
    const m = await market({});
    const sc = await m.school();
    const st = await m.student(sc);
    await m.leg(st, new Date(NOW.getTime() - ALLOWANCE_ATTEMPT_STALE_MS + 1));
    await expect(m.job!.run()).resolves.toEqual(ZERO);
    expect(await m.row(sc.wf, st.party)).toBeUndefined();
  });
});

describe('the ledger rail (T-2176, TST-INS-003, TST-LED-001)', () => {
  /** A ledger run of one student, and one ledger leg left open under a run that ended: neither has a journal. */
  async function stoppedRuns(m: Awaited<ReturnType<typeof market>>) {
    // A ledger run needs no banking: an institution, its schedule and the run row.
    const made = async (status: 'running' | 'failed') => {
      const [institutionId, scheduleId] = [uuidv7(NOW), uuidv7()];
      await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [institutionId]);
      await db.query(`insert into org.allowance_schedule (id, institution_id, name, amount_minor, currency, cadence, member_filter, created_by) values ($1, $2, 'Weekly', 2500, 'USD', 'weekly', '[]', $3)`, [scheduleId, institutionId, uuidv7()]);
      const wf = workflowId(scheduleId, '2026-12-11');
      await db.query(`insert into org.allowance_run (workflow_id, schedule_id, run_date, status, member_count, total_minor, currency, started_at) values ($1, $2, '2026-12-11', $3, 1, 2500, 'USD', $4)`, [wf, scheduleId, status, AGO(5 * HOUR)]);
      const party = uuidv7(NOW);
      const key = transferKey(wf, party);
      await m.app.services.transfers.create({ idempotencyKey: key, kind: 'allowance', toPartyId: party, amount: usd(2_500n) }, AGO(2 * HOUR));
      return { wf, key };
    };
    const [running, ended] = [await made('running'), await made('failed')];
    return async () => ({
      run: (await db.query<{ status: string }>('select status from org.allowance_run where workflow_id = $1', [running.wf])).rows[0]!.status,
      legs: [(await m.app.services.transfers.byKey(running.key))!.state, (await m.app.services.transfers.byKey(ended.key))!.state],
    });
  }
  const DONE = { run: 'failed', legs: ['failed', 'failed'] };

  it.each([
    ['the flag off', { bound: true }, false],
    ['no binding', { bound: false }, true],
    ['the flag on and bound', { bound: true }, true],
  ])('with %s one run ends and records what stopped attempts left, with no vendor call', async (_what, o, perDiem) => {
    const m = await market(o);
    const read = await stoppedRuns(m);
    m.on.perDiem = perDiem;
    const calls = m.bank.calls;
    await expect(m.job!.run()).resolves.toEqual({ ...ZERO, recorded: 1, notSent: 1, closed: 1 });
    expect(await read()).toEqual(DONE);
    expect(m.bank.calls).toBe(calls);
    await expect(m.job!.run()).resolves.toEqual(ZERO);
  });

  it.each([
    ['the orphan sweep', 'left(t.idempotency_key', 'running'],
    ['the run pass', "r.status = 'running' and r.started_at", 'recorded'],
  ] as const)('a throw in %s still lets the other ledger pass run, and is rethrown', async (_what, part, other) => {
    const m = await market({});
    const read = await stoppedRuns(m);
    const orig = db.query.bind(db);
    vi.spyOn(db, 'query').mockImplementation(((sql: string, params?: unknown[]) => (sql.includes(part) ? Promise.reject(new Error('boom ledger')) : orig(sql, params))) as typeof db.query);
    await expect(m.job!.run()).rejects.toThrow('boom ledger');
    vi.restoreAllMocks();
    expect(await read()).toEqual(other === 'running' ? { run: 'failed', legs: ['failed', 'created'] } : { run: 'running', legs: ['created', 'failed'] });
  });
});

describe('the passes and the overlap guard (T-1294)', () => {
  const base = async () => {
    const m = await market({});
    const s = m.app.services;
    const port = m.bank as MemberAccountPort;
    const deps = { db, flags: m.flags, port: () => port, provider: () => m.PROVIDER, transfers: s.transfers, homeOf: m.homeOf, payments: m.payments, clock: () => NOW };
    return { m, deps };
  };

  it('a throwing sweep still lets the resume run, then the error is rethrown', async () => {
    const { m, deps } = await base();
    const sc = await m.school();
    const st = await m.student(sc);
    await m.leg(st, AGO(10 * 60_000));
    await m.payments.recordPayment(sc.wf, st.party, st.key, 'pending', 1);
    const orig = db.query.bind(db);
    // Only the sweep's read mentions the orphan note; the resume's reads never do.
    vi.spyOn(db, 'query').mockImplementation(((sql: string, params?: unknown[]) => (sql.includes('t.note like') ? Promise.reject(new Error('boom sweep')) : orig(sql, params))) as typeof db.query);
    await expect(new AllowancePendingJob(deps).run()).rejects.toThrow('boom sweep');
    vi.restoreAllMocks();
    expect((await m.row(sc.wf, st.party))?.status).toBe('paid');
  });

  it('a throwing resume still lets the sweep run first, and the error is rethrown', async () => {
    const { m, deps } = await base();
    const sc = await m.school();
    const st = await m.student(sc);
    await m.leg(st, AGO(2 * HOUR));
    const failing = { ...deps, transfers: { ...deps.transfers, byKey: () => Promise.reject(new Error('boom resume')) } as unknown as typeof deps.transfers };
    await expect(new AllowancePendingJob(failing).run()).rejects.toThrow('boom resume');
    expect((await m.row(sc.wf, st.party))?.status).toBe('pending');
  });

  it('a call that arrives while a run is going answers `skipped` and does no work', async () => {
    const { m, deps } = await base();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    const job = new AllowancePendingJob({
      ...deps,
      port: () => {
        calls += 1;
        return m.bank as MemberAccountPort;
      },
      flags: { isOn: async () => (await gate, true), keys: () => [] } as unknown as StaticFlags,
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

describe('under the scheduler (T-1294)', () => {
  beforeEach(() => vi.useFakeTimers({ now: 0 }));
  afterEach(() => vi.useRealTimers());

  it('a pass that throws is logged without a key or ref, and the next run still goes', async () => {
    let calls = 0;
    const job = new AllowancePendingJob({
      db,
      flags: new StaticFlags(undefined, { 'wallet.perDiem': true }),
      port: () => {
        calls += 1;
        if (calls === 1) throw Object.assign(new Error('failed for allowance:abc:2026-12-10:def on d:chap1:acct1'), { code: 'PROVIDER_UNAVAILABLE' });
        return undefined;
      },
      provider: () => 'p',
      transfers: {} as never,
      homeOf: async () => undefined,
      payments: { recordPayment: async () => undefined },
    });
    const table: Job = { name: 'allowance-pending', scope: 'market', everyMs: ALLOWANCE_PENDING_CYCLE_MS, run: () => job.run() };
    const lines: string[] = [];
    const s = new Scheduler([table], noLock, (event, fields) => lines.push(`${event} ${JSON.stringify(fields)}`));
    s.start();
    await vi.advanceTimersByTimeAsync(ALLOWANCE_PENDING_CYCLE_MS);
    await s.stop();
    expect(calls).toBe(2);
    expect(lines[0]).toMatch(/^job_failed /);
    expect(lines.join('\n')).not.toMatch(/allowance:|d:chap|acct1/);
    expect(lines[1]).toMatch(/^job_ran /);
  });
});
