// TST-INS-029 (T-1292, REQ-INS-029): an allowance run ends per attempt. Over PGlite, the MemberAccountSimulator and the real activities. A bank call
// holds a PGlite transaction, so an interleaving is driven at the activity boundary: a leg that "returns late" is a `payMember` whose answer is
// recorded after another attempt started (a gate between the two calls), and a leg sent after its check is made by `creditPerDiem` directly.
// Money asserts compare bigint.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, uuidv7, type Money } from '@zuz/domain';
import { MemberAccountSimulator } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { ApprovalService } from '../../approvals/service.ts';
import { AuditService } from '../../audit/service.ts';
import { StaticFlags } from '../../billing/capabilities.ts';
import { AccountService } from '../../ledger/accounts.ts';
import { PostgresLedger } from '../../ledger/post.ts';
import { linkRef } from '../../ops/external-ref.ts';
import { createTestDatabase, type TestDatabase } from '../../test-db.ts';
import { decideKyb } from '../../test-institution.ts';
import { TransferService } from '../../transfers/service.ts';
import { PERDIEM_ACCOUNT_REF } from '../../wallet/member-accounts.ts';
import { creditPerDiem, type PerDiemCreditDeps } from '../../wallet/per-diem-credit.ts';
import { perDiemHome } from '../../wallet/per-diem-home.ts';
import { InstitutionCredit } from '../credit.ts';
import { KybGate } from '../kyb-gate.ts';
import { InstitutionKyb } from '../kyb.ts';
import { InstitutionUsBanking } from '../us-banking.ts';
import { MEMBERS_KIND, ALLOWANCE_ATTEMPT_STALE_MS, LATE_LEG_CASE, PostgresAllowanceActivities, lateLegKey } from './activities.ts';
import { AttemptSuperseded, PaymentRejected, preview, run, transferKey, workflowId, type AllowanceActivities, type Preview } from './workflow.ts';

const NOW = new Date('2026-12-08T08:00:00Z');
// Every start moves the clock past the stale age (T-1295): these tests overlap attempts on purpose, and an overlap is a takeover.
let clockNow = NOW;
const start = (p: Preview): Promise<number> => {
  clockNow = new Date(clockNow.getTime() + ALLOWANCE_ATTEMPT_STALE_MS);
  return acts.startRun(p);
};
const PROVIDER = 'simulator';
const usd = (minor: bigint) => money(minor, 'USD');
const DATE = '2026-12-10';

let db: TestDatabase;
let host: SimulatorHost;
let banking: InstitutionUsBanking;
let acts: PostgresAllowanceActivities;
let transfers: TransferService;
let sim: MemberAccountSimulator;
let creditDeps: PerDiemCreditDeps;
let n = 0;

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost();
  const approvals = new ApprovalService(db);
  const audit = new AuditService(db);
  const kyb = new KybGate(new InstitutionKyb(db, approvals, audit));
  const bank = host.simulators['institution-banking'];
  const platform = await bank.createEntity({ holder: 'platform', institutionId: uuidv7(NOW), legalName: 'holder_platform_subaccounts Israel Global Pay, LLC', ein: '98-7654321', idempotencyKey: 'platform-setup-0001' });
  bank.decide(platform.entityRef);
  banking = new InstitutionUsBanking({ db, flags: new StaticFlags(undefined, { 'institutions.usBanking': true }), audit, kyb, registry: host.registry, platformEntityRef: () => platform.entityRef });
  const ledger = new PostgresLedger(db);
  const accounts = new AccountService(db, ledger);
  transfers = new TransferService(db);
  sim = new MemberAccountSimulator();
  const flags = { isOn: async (k: string) => k === 'wallet.perDiem', keys: () => ['wallet.perDiem'] } as unknown as StaticFlags;
  const homeOf = perDiemHome({ banking, kyb, provider: PROVIDER });
  acts = new PostgresAllowanceActivities(db, ledger, accounts, approvals, transfers, new InstitutionCredit(db, approvals, audit, kyb), () => clockNow, { flags, port: sim, provider: PROVIDER, kyb, homeOf });
  creditDeps = { db, flags, transfers, port: sim, provider: PROVIDER, homeOf };
}, 60_000);
afterAll(async () => db.close());

interface School {
  id: string;
  scheduleId: string;
  home: string;
  wf: string;
}
interface Student {
  party: string;
  enrolment: string;
}

async function school(funds = 100_000n): Promise<School> {
  n += 1;
  const id = uuidv7(NOW);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [id]);
  await decideKyb(db, id);
  await banking.link(id, uuidv7(NOW), { holder: 'institution', usEntity: { legalName: `ent_ok Friends ${n}`, ein: '12-3456789' } }, `own-link-${n}-0001`, '198.51.100.4', NOW);
  const ref = (await banking.account(id))!.ref!;
  await banking.onProviderApplication(ref, host.simulators['institution-banking'].decide(ref), NOW);
  const home = `h:${ref}`;
  sim.fundHome(home, usd(funds));
  const scheduleId = uuidv7();
  await db.query(`insert into org.allowance_schedule (id, institution_id, name, amount_minor, currency, cadence, member_filter, created_by) values ($1, $2, 'Weekly', 2500, 'USD', 'weekly', '[]', $3)`, [scheduleId, id, uuidv7()]);
  return { id, scheduleId, home, wf: workflowId(scheduleId, DATE) };
}

/** `party` may be given to fix the order a run lists its students in (they are listed by party id). */
async function student(s: School, party = uuidv7(NOW)): Promise<Student> {
  n += 1;
  const enrolment = uuidv7(NOW);
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [enrolment, s.id, party]);
  const opened = await sim.openAccount({ subjectId: enrolment, homeRef: s.home, owner: { firstName: 'Test', lastName: 'Owner', email: 'owner@example.test', mobile: `+1415558${String(1000 + n)}` } }, `open-${enrolment}`);
  if (!('accountRef' in opened)) throw new Error('no account');
  await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolment, provider: PROVIDER, externalId: opened.accountRef });
  return { party, enrolment };
}

const keyOf = (s: School, st: Student) => transferKey(s.wf, st.party);
const row = async (s: School, st: Student) => (await db.query<{ status: string; error: string | null; attempts: number }>('select status, error, attempts from org.allowance_payment where workflow_id = $1 and member_party_id = $2', [s.wf, st.party])).rows[0];
const rowCount = async (s: School) => Number((await db.query<{ c: string }>('select count(*)::text as c from org.allowance_payment where workflow_id = $1', [s.wf])).rows[0]!.c);
const runRow = async (s: School) => (await db.query<{ status: string; member_count: number; failures: number }>('select status, member_count, failures from org.allowance_run where workflow_id = $1', [s.wf])).rows[0]!;
const events = async (s: School) => (await db.query<{ payload: { attempt: number; status: string; paid: string; failures: string; total: { minor: string; currency: string } } }>(`select payload from ops.outbox where type = 'allowance.run.completed' and payload->>'workflowId' = $1 order by (payload->>'attempt')::int`, [s.wf])).rows.map((r) => r.payload);
const markers = async (kind: string, s: School) => (await db.query<{ seq: number; value: string }>('select seq, value from ops.workflow_marker where kind = $1 and subject_id = $2 order by seq', [kind, s.scheduleId])).rows;
const lateCases = async (s: School) => (await db.query<{ dedupe_key: string; kind: string; severity: string; payload: Record<string, unknown> }>(`select dedupe_key, kind, severity, payload from ops.case where kind = $1 and payload->>'workflowId' = $2`, [LATE_LEG_CASE, s.wf])).rows;
const bankMoves = async (s: School) => Number((await db.query<{ c: string }>(`select count(*)::text as c from ops.transfer where idempotency_key like $1 and state in ('submitted', 'pending', 'settled')`, [`${s.wf}:%`])).rows[0]!.c);
const bal = async (st: Student) => {
  const ref = (await db.query<{ external_id: string }>('select external_id from ops.external_ref where entity_type = $1 and entity_id = $2', [PERDIEM_ACCOUNT_REF, st.enrolment])).rows[0]!.external_id;
  return (await sim.account(ref)).balance.minor;
};

/** After every step: no pending row sits under a closed run unless its late-leg case is open. */
async function noOrphan(s: School) {
  const r = await runRow(s);
  if (r.status !== 'completed' && r.status !== 'failed') return;
  const pending = Number((await db.query<{ c: string }>(`select count(*)::text as c from org.allowance_payment where workflow_id = $1 and status = 'pending'`, [s.wf])).rows[0]!.c);
  if (pending > 0) expect((await lateCases(s)).length).toBe(1);
}

/** What `run()` does for one attempt, step by step: the preview, the start (answers the attempt), and one payment. */
/** The run as one that started before its members were stored (T-2304): only such a run can list fewer members on a later attempt. */
const forgetMembers = async (s: School): Promise<void> => {
  await db.query('alter table ops.workflow_marker disable trigger user');
  await db.query('delete from ops.workflow_marker where kind = $1 and subject_id = $2', [MEMBERS_KIND(DATE), s.scheduleId]);
  await db.query('alter table ops.workflow_marker enable trigger user');
};
async function begin(s: School): Promise<{ p: Preview; attempt: number }> {
  const p = await preview(acts, s.scheduleId, DATE);
  return { p, attempt: await start(p) };
}
async function pay(s: School, st: Student, attempt: number, amount: Money = usd(2_500n)) {
  const answer = await acts.payMember(s.wf, keyOf(s, st), st.party, amount, attempt);
  await acts.recordPayment(s.wf, st.party, keyOf(s, st), answer.status, 1, undefined, undefined, attempt);
  return answer;
}
/** A leg that attempt 0 sends AFTER it passed its check: the bank-side work of `payMember`, with no supersession check. */
const sendLate = (s: School, st: Student, amount: Money = usd(2_500n)) => creditPerDiem(creditDeps, { key: keyOf(s, st), enrolmentId: st.enrolment, amount }, NOW);

describe('the attempt travels and a superseded attempt stops paying (TST-INS-029)', () => {
  it('startRun answers its attempt; run() passes it to every activity; a rerun closes with its own event', async () => {
    const s = await school();
    await student(s);
    const seen: Record<string, (number | undefined)[]> = { pay: [], rec: [], end: [] };
    const spy: AllowanceActivities = {
      loadSchedule: (id) => acts.loadSchedule(id),
      listMembers: (i, f) => acts.listMembers(i, f),
      recordRun: async (p, st, extra) => {
        if (extra?.attempt !== undefined) seen['end']!.push(extra.attempt);
        await acts.recordRun(p, st, extra);
      },
      isApproved: (w, t, r) => acts.isApproved(w, t, r),
      startRun: (p) => start(p),
      payMember: (w, k, m, a, at) => {
        seen['pay']!.push(at);
        return acts.payMember(w, k, m, a, at);
      },
      recordPayment: (w, m, k, st, at, j, e, attempt) => {
        seen['rec']!.push(attempt);
        return acts.recordPayment(w, m, k, st, at, j, e, attempt);
      },
      emitSummary: (x) => acts.emitSummary(x),
    };
    const first = await run(spy, s.scheduleId, DATE, uuidv7());
    expect(first).toMatchObject({ status: 'completed', attempt: 0, paid: 1 });
    expect(first.superseded).toBeUndefined();
    const second = await run(spy, s.scheduleId, DATE, uuidv7());
    expect(second).toMatchObject({ status: 'completed', attempt: 1 });
    expect(seen).toEqual({ pay: [0, 1], rec: [0, 1], end: [0, 1] });
    expect((await events(s)).map((e) => e.attempt)).toEqual([0, 1]);
    // The same attempt ending twice sends nothing more.
    await acts.recordRun(await preview(acts, s.scheduleId, DATE), 'completed', { attempt: 1 });
    expect((await events(s)).length).toBe(2);
  });

  it('AttemptSuperseded is thrown once per member and never retried: no failure row, no end, no event, nobody paid', async () => {
    const s = await school();
    const sts = [await student(s), await student(s), await student(s)];
    // A second start lands as soon as attempt 0's own start has answered: attempt 0 is superseded before its first payment.
    const calls = new Map<string, number>();
    const thrown: unknown[] = [];
    const stalled: AllowanceActivities = {
      loadSchedule: (id) => acts.loadSchedule(id),
      listMembers: (i, f) => acts.listMembers(i, f),
      recordRun: (p, st, extra) => acts.recordRun(p, st, extra),
      isApproved: (w, t, r) => acts.isApproved(w, t, r),
      startRun: async (p) => {
        const mine = await start(p);
        await start(p);
        return mine;
      },
      payMember: async (w, k, m, a, at) => {
        calls.set(m, (calls.get(m) ?? 0) + 1);
        try {
          return await acts.payMember(w, k, m, a, at);
        } catch (e) {
          thrown.push(e);
          throw e;
        }
      },
      recordPayment: (w, m, k, st, at, j, e, attempt) => acts.recordPayment(w, m, k, st, at, j, e, attempt),
      emitSummary: (x) => acts.emitSummary(x),
    };
    const r = await run(stalled, s.scheduleId, DATE, uuidv7());
    expect(r).toMatchObject({ status: 'running', superseded: true, attempt: 0, paid: 0, failures: 0 });
    expect(thrown.length).toBe(3);
    expect(thrown.every((e) => e instanceof AttemptSuperseded)).toBe(true);
    expect([...calls.values()].every((c) => c === 1)).toBe(true);
    expect(await rowCount(s)).toBe(0);
    expect(await bankMoves(s)).toBe(0);
    expect(await bal(sts[0]!)).toBe(0n);
    expect(await runRow(s)).toMatchObject({ status: 'running' });
    expect(await markers('allowance_ended:' + DATE, s)).toEqual([]);
    expect((await events(s)).length).toBe(0);
  });

  it('run() returns the end read from the rows: a leg pending at the bank is running with pending 1; a row another attempt raised before the end wins over its counts', async () => {
    const s = await school();
    const a = await student(s);
    sim.pendingPayment(keyOf(s, a));
    const r = await run(acts, s.scheduleId, DATE, uuidv7());
    expect(r).toMatchObject({ status: 'running', paid: 0, pending: 1, failures: 0, attempt: 0 });
    expect(r.total.minor).toBe(0n);
    expect(await runRow(s)).toMatchObject({ status: 'running' });
    // A second school: run() counts one paid, but a late leg for C is raised pending (by a superseded attempt) just before the end.
    const t = await school();
    const b = await student(t);
    const wrapped: AllowanceActivities = {
      loadSchedule: (id) => acts.loadSchedule(id),
      listMembers: (i, f) => acts.listMembers(i, f),
      isApproved: (w, tt, rq) => acts.isApproved(w, tt, rq),
      startRun: (p) => start(p),
      payMember: (w, k, m, am, at) => acts.payMember(w, k, m, am, at),
      recordPayment: (w, m, k, st, at, j, e, attempt) => acts.recordPayment(w, m, k, st, at, j, e, attempt),
      emitSummary: (x) => acts.emitSummary(x),
      recordRun: async (p, st, extra) => {
        if (extra?.attempt !== undefined) {
          const c = await student(t); // enrolled after the preview, so this invocation never listed it
          sim.pendingPayment(keyOf(t, c));
          await sendLate(t, c);
          await acts.recordPayment(t.wf, c.party, keyOf(t, c), 'pending', 1, undefined, undefined, extra.attempt);
        }
        return acts.recordRun(p, st, extra);
      },
    };
    const late = await run(wrapped, t.scheduleId, DATE, uuidv7());
    expect(late).toMatchObject({ status: 'running', paid: 1, pending: 1, failures: 0 });
    expect(late.total.minor).toBe(2_500n);
    expect((await runRow(t)).status).toBe(late.status);
    expect((await events(t)).length).toBe(0);
    await row(t, b);
    // A clean close returns what the row says.
    const u = await school();
    await student(u);
    const ok = await run(acts, u.scheduleId, DATE, uuidv7());
    expect(ok).toMatchObject({ status: 'completed', paid: 1, pending: 0, failures: 0 });
    expect(ok.total.minor).toBe(2_500n);
    expect((await runRow(u)).status).toBe(ok.status);
  });

  it('a per-diem payMember without an attempt is a plain error and calls nothing', async () => {
    const s = await school();
    const a = await student(s);
    await begin(s);
    const err = await acts.payMember(s.wf, keyOf(s, a), a.party, usd(2_500n)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).name).toBe('Error');
    expect(await bankMoves(s)).toBe(0);
  });

  it('a superseded payMember calls nothing and the workflow rethrows it at once (fake activities)', async () => {
    let calls = 0;
    const recorded: string[] = [];
    const members = [{ memberPartyId: uuidv7() }, { memberPartyId: uuidv7() }];
    const fake: AllowanceActivities = {
      loadSchedule: async () => ({ institutionId: uuidv7(), amount: usd(2_500n), memberFilter: [], active: true }),
      listMembers: async () => members,
      recordRun: async () => undefined,
      isApproved: async () => true,
      startRun: async () => 4,
      payMember: async () => {
        calls += 1;
        throw new AttemptSuperseded(4);
      },
      recordPayment: async (_w, _m, _k, status) => {
        recorded.push(status);
      },
      emitSummary: async () => {
        recorded.push('emit');
      },
    };
    const r = await run(fake, uuidv7(), DATE, uuidv7());
    expect(r).toMatchObject({ status: 'running', superseded: true, attempt: 4, paid: 0, failures: 0, pending: 0 });
    expect(r.total.minor).toBe(0n);
    expect(calls).toBe(2); // one call per worker, never three
    expect(recorded).toEqual([]);
  });

  it('OVERLAP: attempt 0 returns late, attempt 1 pays B and closes once; attempt 0 raises its rows, pays nobody else and writes no end', async () => {
    const s = await school(1_000_000n);
    // 22 students listed in a fixed order: the 20 workers take the first 20, the last two wait in the queue.
    const all: Student[] = [];
    for (let i = 1; i <= 22; i++) all.push(await student(s, `00000000-0000-7000-8000-${String(i).padStart(12, '0')}`));
    const held = new Set(all.slice(0, 20).map((x) => x.party));
    let release: () => void = () => undefined;
    let enteredAllNow: () => void = () => undefined;
    const released = new Promise<void>((r) => (release = r));
    const enteredAll = new Promise<void>((r) => (enteredAllNow = r));
    let entered = 0;
    const asked: string[] = [];
    const gated: AllowanceActivities = {
      loadSchedule: (id) => acts.loadSchedule(id),
      listMembers: (i, f) => acts.listMembers(i, f),
      recordRun: (p, st, extra) => acts.recordRun(p, st, extra),
      isApproved: (w, t, r) => acts.isApproved(w, t, r),
      startRun: (p) => start(p),
      payMember: async (w, k, m, a, at) => {
        asked.push(m);
        const out = await acts.payMember(w, k, m, a, at);
        if (held.has(m)) {
          entered += 1;
          if (entered === 20) enteredAllNow();
          await released; // the leg is at the bank; its answer comes back late
        }
        return out;
      },
      recordPayment: (w, m, k, st, at, j, e, attempt) => acts.recordPayment(w, m, k, st, at, j, e, attempt),
      emitSummary: (x) => acts.emitSummary(x),
    };
    const first = run(gated, s.scheduleId, DATE, uuidv7());
    await enteredAll;
    expect(await bankMoves(s)).toBe(20);
    expect(await rowCount(s)).toBe(0);
    // Attempt 1 starts while attempt 0's twenty legs are out, and pays B (the 21st) itself.
    const second = await begin(s);
    expect(second.attempt).toBe(1);
    const b = all[20]!;
    const d = all[21]!;
    await pay(s, b, 1);
    expect(await row(s, b)).toMatchObject({ status: 'paid' });
    await noOrphan(s);
    // Attempt 0 resumes: its twenty rows are inserted (raises, accepted), then its next payMember finds it superseded.
    release();
    const r0 = await first;
    expect(r0).toMatchObject({ status: 'running', superseded: true, attempt: 0, paid: 20 });
    expect(await rowCount(s)).toBe(21);
    expect(await row(s, all[0]!)).toMatchObject({ status: 'paid' });
    expect(await row(s, d)).toBeUndefined();
    expect(await bankMoves(s)).toBe(21);
    expect(await bal(d)).toBe(0n);
    expect(new Set(asked).size).toBe(asked.length); // nobody was asked twice: the superseded attempt is never retried
    expect(await runRow(s)).toMatchObject({ status: 'running' });
    expect(await markers('allowance_ended:' + DATE, s)).toEqual([]);
    expect((await events(s)).length).toBe(0);
    await noOrphan(s);
    // Attempt 1 ends: the run closes once, the event carries attempt 1 and the counts of the rows.
    await acts.recordRun(second.p, 'completed', { failures: 0, attempt: 1 });
    expect(await runRow(s)).toMatchObject({ status: 'completed', failures: 0 });
    const ev = await events(s);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ attempt: 1, status: 'completed', paid: '21', failures: '0' });
    expect(BigInt(ev[0]!.total.minor)).toBe(21n * 2_500n);
    // Attempt 0's end after the close writes nothing, and a later superseded write changes no event.
    await acts.recordRun(second.p, 'failed', { failures: 9, attempt: 0 });
    await acts.emitSummary({ workflowId: s.wf, status: 'failed', paid: 20, pending: 0, failures: 9, total: usd(0n), attempt: 0 });
    expect(await runRow(s)).toMatchObject({ status: 'completed', failures: 0 });
    expect((await events(s)).length).toBe(1);
    await noOrphan(s);
  }, 120_000);
});

describe('the run ends from its rows, only for the latest attempt (TST-INS-029)', () => {
  it('(i) attempt 0 raises C to pending BEFORE attempt 1 ends: attempt 1 ends running with marker seq 1 and no event, though its own counts said completed', async () => {
    const s = await school();
    const a = await student(s);
    const c = await student(s);
    const first = await begin(s);
    expect(first.attempt).toBe(0);
    sim.pendingPayment(keyOf(s, c));
    const late = await acts.payMember(s.wf, keyOf(s, c), c.party, usd(2_500n), 0); // attempt 0's call for C, answer not recorded yet
    expect(late).toEqual({ status: 'pending' });
    await db.query(`update org.member set status = 'removed' where id = $1`, [c.enrolment]); // attempt 1 never lists C
    await forgetMembers(s);
    const second = await begin(s);
    expect(second).toMatchObject({ attempt: 1 });
    expect(second.p.members).toHaveLength(1);
    await pay(s, a, 1);
    await acts.recordPayment(s.wf, c.party, keyOf(s, c), 'pending', 1, undefined, undefined, 0);
    expect(await row(s, c)).toMatchObject({ status: 'pending' });
    // Attempt 1's counts: one paid, none failed, none pending. The rows say otherwise.
    await acts.recordRun(second.p, 'completed', { failures: 0, attempt: 1 });
    expect(await runRow(s)).toMatchObject({ status: 'running', failures: 0 });
    expect(await markers('allowance_ended:' + DATE, s)).toEqual([{ seq: 1, value: 'pending' }]);
    expect((await events(s)).length).toBe(0);
    expect(await lateCases(s)).toHaveLength(0);
    // A second end of the same attempt keeps the first marker.
    await acts.recordRun(second.p, 'completed', { failures: 0, attempt: 1 });
    expect(await markers('allowance_ended:' + DATE, s)).toEqual([{ seq: 1, value: 'pending' }]);
    await noOrphan(s);
  });

  it('(ii) attempt 0 raises C AFTER attempt 1 closed the run: the row is inserted, the run stays completed, no second event, ONE late-leg case', async () => {
    const s = await school();
    const a = await student(s);
    const c = await student(s);
    const d = await student(s);
    await begin(s);
    sim.pendingPayment(keyOf(s, c));
    await acts.payMember(s.wf, keyOf(s, c), c.party, usd(2_500n), 0);
    const dAnswer = await acts.payMember(s.wf, keyOf(s, d), d.party, usd(2_500n), 0);
    expect(dAnswer).toMatchObject({ status: 'paid' });
    await db.query(`update org.member set status = 'removed' where id in ($1, $2)`, [c.enrolment, d.enrolment]);
    await forgetMembers(s);
    const second = await begin(s);
    await pay(s, a, 1);
    await acts.recordRun(second.p, 'completed', { failures: 0, attempt: 1 });
    expect(await runRow(s)).toMatchObject({ status: 'completed' });
    const closed = await events(s);
    expect(closed).toHaveLength(1);
    expect(closed[0]).toMatchObject({ attempt: 1, status: 'completed', paid: '1', failures: '0' });
    expect(BigInt(closed[0]!.total.minor)).toBe(2_500n);
    await noOrphan(s);
    // C's late answer: a pending row under a completed run.
    await acts.recordPayment(s.wf, c.party, keyOf(s, c), 'pending', 1, undefined, undefined, 0);
    expect(await row(s, c)).toMatchObject({ status: 'pending' });
    expect(await runRow(s)).toMatchObject({ status: 'completed' });
    expect(await events(s)).toHaveLength(1);
    const cases = await lateCases(s);
    expect(cases).toHaveLength(1);
    expect(cases[0]).toMatchObject({ kind: LATE_LEG_CASE, severity: 'high', dedupe_key: lateLegKey(s.wf, 1) });
    expect(cases[0]!.payload).toEqual({ workflowId: s.wf, attempt: 1, transferKey: keyOf(s, c), status: 'pending' });
    await noOrphan(s);
    // A second late write for the same run and attempt (D, paid) writes its row and opens no second case.
    await acts.recordPayment(s.wf, d.party, keyOf(s, d), 'paid', 1, undefined, undefined, 0);
    expect(await row(s, d)).toMatchObject({ status: 'paid' });
    expect(await lateCases(s)).toHaveLength(1);
    expect(await runRow(s)).toMatchObject({ status: 'completed' });
    expect(await events(s)).toHaveLength(1);
    await noOrphan(s);
  });

  it('a failed row closes the run failed with its event, and an end never reopens a closed run', async () => {
    const s = await school();
    const a = await student(s);
    const b = await student(s, uuidv7(NOW));
    await db.query(`delete from org.member where id = $1`, [b.enrolment]); // b has no enrolment row: not_enrolled
    const { p, attempt } = await begin(s);
    await pay(s, a, attempt);
    await acts.recordPayment(s.wf, b.party, keyOf(s, b), 'failed', 1, undefined, 'not_enrolled', attempt);
    await acts.recordRun(p, 'completed', { failures: 1, attempt });
    expect(await runRow(s)).toMatchObject({ status: 'failed', failures: 1 });
    expect(await events(s)).toHaveLength(1);
    expect((await events(s))[0]).toMatchObject({ attempt: 0, status: 'failed', paid: '1', failures: '1' });
    // A closed run is never written back to running by an end.
    await acts.recordRun(p, 'running', { failures: 0, attempt });
    expect(await runRow(s)).toMatchObject({ status: 'failed' });
  });
});

describe('a payment row always follows the leg at the bank (TST-INS-029)', () => {
  it('CASE 1: attempt 0 listed C, attempt 1 did not: C has a row, the rows exceed member_count, and a pending C holds the run open', async () => {
    const s = await school();
    const a = await student(s);
    const b = await student(s);
    const c = await student(s);
    await begin(s);
    sim.pendingPayment(keyOf(s, c));
    await acts.payMember(s.wf, keyOf(s, c), c.party, usd(2_500n), 0); // sent before attempt 0 was superseded
    await db.query(`update org.member set status = 'removed' where id = $1`, [c.enrolment]);
    await forgetMembers(s);
    const second = await begin(s);
    expect(second.p.memberCount).toBe(2);
    await pay(s, a, 1);
    await pay(s, b, 1);
    await acts.recordPayment(s.wf, c.party, keyOf(s, c), 'pending', 1, undefined, undefined, 0);
    expect(await row(s, c)).toMatchObject({ status: 'pending' });
    expect(await rowCount(s)).toBe(3);
    expect((await runRow(s)).member_count).toBe(2);
    expect(await rowCount(s)).toBeGreaterThan((await runRow(s)).member_count);
    await acts.recordRun(second.p, 'completed', { failures: 0, attempt: 1 });
    expect(await runRow(s)).toMatchObject({ status: 'running' });
    expect((await events(s)).length).toBe(0);
    // T-1289 finds it: a pending row under a per_diem run, with its key.
    const found = await db.query<{ transfer_key: string }>(`select transfer_key from org.allowance_payment where workflow_id = $1 and status = 'pending'`, [s.wf]);
    expect(found.rows.map((x) => x.transfer_key)).toEqual([keyOf(s, c)]);
  });

  it('CASE 2: attempt 1 records C pending (no transfer), T-1289 sets it failed not_sent, attempt 0 then sends the leg: the row is raised to pending, then paid', async () => {
    const s = await school();
    const c = await student(s);
    await begin(s);
    const second = await begin(s);
    // No transfer under the key yet: the passed status is used.
    await acts.recordPayment(s.wf, c.party, keyOf(s, c), 'pending', 1, undefined, undefined, second.attempt);
    expect(await row(s, c)).toMatchObject({ status: 'pending' });
    expect(await transfers.byKey(keyOf(s, c))).toBeUndefined();
    // T-1289's locked update (simulated): pending with no transfer becomes failed not_sent.
    await db.query(`update org.allowance_payment set status = 'failed', error = 'not_sent' where workflow_id = $1 and member_party_id = $2 and status = 'pending'`, [s.wf, c.party]);
    // Attempt 0 passed its check before attempt 1 started and now creates and sends C's leg.
    sim.pendingPayment(keyOf(s, c));
    expect((await sendLate(s, c)).status).toBe('pending');
    await acts.recordPayment(s.wf, c.party, keyOf(s, c), 'pending', 1, undefined, undefined, 0);
    expect(await row(s, c)).toMatchObject({ status: 'pending', error: null });
    // The leg lands: the next answer under the key is paid, and the row follows.
    expect((await sendLate(s, c)).status).toBe('settled');
    await acts.recordPayment(s.wf, c.party, keyOf(s, c), 'pending', 1, undefined, undefined, 0);
    expect(await row(s, c)).toMatchObject({ status: 'paid' });
    expect(await bal(c)).toBe(2_500n);
    // A paid row is never changed, not even by the latest attempt asking for failed.
    await acts.recordPayment(s.wf, c.party, keyOf(s, c), 'failed', 1, undefined, 'no_per_diem_account', second.attempt);
    expect(await row(s, c)).toMatchObject({ status: 'paid', error: null });
  });

  it('CASE 3: attempt 0 sends USD 25.00, the schedule becomes USD 30.00, attempt 1 gets IDEMPOTENCY_CONFLICT and passes failed: the row follows the transfer', async () => {
    const s = await school();
    const c = await student(s);
    const d = await student(s);
    await begin(s);
    sim.pendingPayment(keyOf(s, c));
    expect(await acts.payMember(s.wf, keyOf(s, c), c.party, usd(2_500n), 0)).toEqual({ status: 'pending' });
    expect(await acts.payMember(s.wf, keyOf(s, d), d.party, usd(2_500n), 0)).toMatchObject({ status: 'paid' });
    await db.query(`update org.allowance_schedule set amount_minor = 3000 where id = $1`, [s.scheduleId]);
    const second = await begin(s);
    for (const st of [c, d]) {
      const err = await acts.payMember(s.wf, keyOf(s, st), st.party, usd(3_000n), second.attempt).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(PaymentRejected);
      expect((err as PaymentRejected).reason).toBe('idempotency_conflict');
      await acts.recordPayment(s.wf, st.party, keyOf(s, st), 'failed', 1, undefined, 'idempotency_conflict', second.attempt);
    }
    expect(await row(s, c)).toMatchObject({ status: 'pending', error: null });
    expect(await row(s, d)).toMatchObject({ status: 'paid', error: null });
    expect(BigInt((await transfers.byKey(keyOf(s, c)))!.amount.minor)).toBe(2_500n);
    // The run stays open for C; money is at the bank and a row says so.
    await acts.recordRun(second.p, 'failed', { failures: 2, attempt: second.attempt });
    expect(await runRow(s)).toMatchObject({ status: 'running', failures: 0 });
  });

  it('a superseded attempt never writes failed over a row; the latest attempt turns pending to failed only on a failed transfer', async () => {
    const s = await school(100n); // the home holds USD 1.00: a USD 25.00 credit is rejected
    const a = await student(s);
    const b = await student(s);
    const e = await student(s);
    await begin(s);
    const second = await begin(s);
    // A pending row (no transfer) and a failed no-transfer write from the superseded attempt: unchanged.
    await acts.recordPayment(s.wf, a.party, keyOf(s, a), 'pending', 1, undefined, undefined, second.attempt);
    await acts.recordPayment(s.wf, a.party, keyOf(s, a), 'failed', 1, undefined, 'no_per_diem_account', 0);
    expect(await row(s, a)).toMatchObject({ status: 'pending', error: null });
    // The latest attempt's own no-transfer failed write does not turn a pending row failed either: only T-1289's locked update does.
    await acts.recordPayment(s.wf, a.party, keyOf(s, a), 'failed', 1, undefined, 'per_diem_off', second.attempt);
    expect(await row(s, a)).toMatchObject({ status: 'pending' });
    // A rejected leg (a definite bank refusal): the superseded attempt cannot fail a pending row, the latest can.
    await acts.recordPayment(s.wf, b.party, keyOf(s, b), 'pending', 1, undefined, undefined, second.attempt);
    expect((await sendLate(s, b)).status).toBe('rejected');
    await acts.recordPayment(s.wf, b.party, keyOf(s, b), 'failed', 1, undefined, 'INSUFFICIENT_FUNDS', 0);
    expect(await row(s, b)).toMatchObject({ status: 'pending' });
    await acts.recordPayment(s.wf, b.party, keyOf(s, b), 'failed', 1, undefined, 'INSUFFICIENT_FUNDS', second.attempt);
    expect(await row(s, b)).toMatchObject({ status: 'failed', error: 'INSUFFICIENT_FUNDS' });
    // A missing row is inserted by whichever attempt writes.
    await acts.recordPayment(s.wf, e.party, keyOf(s, e), 'failed', 1, undefined, 'no_per_diem_account', 0);
    expect(await row(s, e)).toMatchObject({ status: 'failed', error: 'no_per_diem_account' });
    // A superseded attempt writes nothing over a failed row either.
    await acts.recordPayment(s.wf, e.party, keyOf(s, e), 'failed', 3, undefined, 'other', 0);
    expect(await row(s, e)).toMatchObject({ attempts: 1, error: 'no_per_diem_account' });
  });
});
