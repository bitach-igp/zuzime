// TST-INS-029 (T-1289, REQ-INS-029): `resumePendingAllowances` finishes pending per-diem payments under their own keys and closes the latest
// ended attempt once. Over PGlite, the MemberAccountSimulator and the real activities. A bank call holds a PGlite transaction, so the race with a
// rerun is driven at its seams: a hook that runs right after the worker's "no transfer" read (the rerun creating the leg), and the two orders of
// commit. Money asserts compare bigint.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { MemberAccountError, MemberAccountSimulator, type MoveInput, type MoveResult } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { ApprovalService } from '../../approvals/service.ts';
import { AuditService } from '../../audit/service.ts';
import { StaticFlags } from '../../billing/capabilities.ts';
import { AccountService } from '../../ledger/accounts.ts';
import { PostgresLedger } from '../../ledger/post.ts';
import { linkRef } from '../../ops/external-ref.ts';
import { putMarker } from '../../ops/workflow-marker.ts';
import { createTestDatabase, type TestDatabase } from '../../test-db.ts';
import { decideKyb } from '../../test-institution.ts';
import { TransferService } from '../../transfers/service.ts';
import { PERDIEM_ACCOUNT_REF } from '../../wallet/member-accounts.ts';
import { creditNote, creditPerDiem } from '../../wallet/per-diem-credit.ts';
import { perDiemHome } from '../../wallet/per-diem-home.ts';
import { InstitutionCredit } from '../credit.ts';
import { KybGate } from '../kyb-gate.ts';
import { InstitutionKyb } from '../kyb.ts';
import { InstitutionUsBanking } from '../us-banking.ts';
import { MEMBERS_KIND, ALLOWANCE_ATTEMPT_STALE_MS, PostgresAllowanceActivities, RUN_STOPPED } from './activities.ts';
import { closeStoppedLedgerRuns, RESUME_BLOCKED_CASE, resumeBlockedKey, resumePendingAllowances, type ResumeDeps } from './resume.ts';
import { AttemptSuperseded, PaymentRejected, preview, run, transferKey, workflowId, type Preview } from './workflow.ts';

const NOW = new Date('2026-12-08T08:00:00Z');
const PROVIDER = 'simulator';
const usd = (minor: bigint) => money(minor, 'USD');
const DATE = '2026-12-10';

class SpySim extends MemberAccountSimulator {
  calls = 0;
  down = false;
  override async move(input: MoveInput, key: string): Promise<MoveResult> {
    this.calls += 1;
    if (this.down) throw new MemberAccountError('PROVIDER_UNAVAILABLE', 'Simulated outage');
    return super.move(input, key);
  }
  override async moveStatus(ref: string) {
    this.calls += 1;
    return super.moveStatus(ref);
  }
}

let db: TestDatabase;
let host: SimulatorHost;
let banking: InstitutionUsBanking;
let acts: PostgresAllowanceActivities;
let transfers: TransferService;
let sim: SpySim;
let deps: ResumeDeps;
let n = 0;
/** The same activities with no per-diem options: every run of theirs is on the ledger rail. `ledgerClock` is theirs alone. */
let ledger: PostgresLedger;
let accounts: AccountService;
let ledgerActs: PostgresAllowanceActivities;
let ledgerClock = NOW;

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
  ledger = new PostgresLedger(db);
  accounts = new AccountService(db, ledger);
  transfers = new TransferService(db);
  sim = new SpySim();
  const flags = { isOn: async (k: string) => k === 'wallet.perDiem', keys: () => ['wallet.perDiem'] } as unknown as StaticFlags;
  const homeOf = perDiemHome({ banking, kyb, provider: PROVIDER });
  acts = new PostgresAllowanceActivities(db, ledger, accounts, approvals, transfers, new InstitutionCredit(db, approvals, audit, kyb), () => NOW, { flags, port: sim, provider: PROVIDER, kyb, homeOf });
  deps = { db, flags, transfers, port: sim, provider: PROVIDER, homeOf, payments: acts };
  ledgerActs = new PostgresAllowanceActivities(db, ledger, accounts, approvals, transfers, new InstitutionCredit(db, approvals, audit, kyb), () => ledgerClock);
}, 60_000);
afterAll(async () => db.close());
// A pass reads every pending row in the database, so a test starts with none left over from another one.
beforeEach(async () => {
  await db.query(`update org.allowance_payment set status = 'failed', error = 'residue' where status = 'pending'`);
  await db.query(`update org.allowance_run set status = 'failed' where status = 'running'`);
});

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

async function student(s: School): Promise<Student> {
  n += 1;
  const party = uuidv7(NOW);
  const enrolment = uuidv7(NOW);
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [enrolment, s.id, party]);
  const opened = await sim.openAccount({ subjectId: enrolment, homeRef: s.home, owner: { firstName: 'Test', lastName: 'Owner', email: 'owner@example.test', mobile: `+1415557${String(1000 + n)}` } }, `open-${enrolment}`);
  if (!('accountRef' in opened)) throw new Error('no account');
  await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolment, provider: PROVIDER, externalId: opened.accountRef });
  return { party, enrolment };
}

const keyOf = (s: School, st: Student) => transferKey(s.wf, st.party);
const row = async (s: School, st: Student) => (await db.query<{ status: string; error: string | null }>('select status, error from org.allowance_payment where workflow_id = $1 and member_party_id = $2', [s.wf, st.party])).rows[0];
const runRow = async (s: School) => (await db.query<{ status: string; failures: number }>('select status, failures from org.allowance_run where workflow_id = $1', [s.wf])).rows[0]!;
const events = async (s: School) => (await db.query<{ payload: { attempt: number; status: string; paid: string; failures: string; total: { minor: string; currency: string } } }>(`select payload from ops.outbox where type = 'allowance.run.completed' and payload->>'workflowId' = $1 order by (payload->>'attempt')::int`, [s.wf])).rows.map((r) => r.payload);
const ended = async (s: School) => (await db.query<{ seq: number }>('select seq from ops.workflow_marker where kind = $1 and subject_id = $2 order by seq', [`allowance_ended:${DATE}`, s.scheduleId])).rows.map((r) => r.seq);
const bal = async (st: Student) => {
  const ref = (await db.query<{ external_id: string }>('select external_id from ops.external_ref where entity_type = $1 and entity_id = $2', [PERDIEM_ACCOUNT_REF, st.enrolment])).rows[0]!.external_id;
  return (await sim.account(ref)).balance.minor;
};
const pass = (now = NOW, limit = 50, d: ResumeDeps = deps) => resumePendingAllowances(d, now, limit);

/** The run as one that started before its members were stored (T-2304): only such a run can list fewer members on a later attempt. */
const forgetMembers = async (s: School): Promise<void> => {
  await db.query('alter table ops.workflow_marker disable trigger user');
  await db.query('delete from ops.workflow_marker where kind = $1 and subject_id = $2', [MEMBERS_KIND(DATE), s.scheduleId]);
  await db.query('alter table ops.workflow_marker enable trigger user');
};
async function begin(s: School): Promise<{ p: Preview; attempt: number }> {
  const p = await preview(acts, s.scheduleId, DATE);
  return { p, attempt: await acts.startRun(p) };
}
async function pay(s: School, st: Student, attempt: number) {
  const answer = await acts.payMember(s.wf, keyOf(s, st), st.party, usd(2_500n), attempt);
  await acts.recordPayment(s.wf, st.party, keyOf(s, st), answer.status, 1, undefined, undefined, attempt);
  return answer;
}
/** A payment row raised pending with no transfer under its key (a PROVIDER_UNAVAILABLE before the leg was created). */
const rowNoLeg = (s: School, st: Student, attempt: number) => acts.recordPayment(s.wf, st.party, keyOf(s, st), 'pending', 1, undefined, undefined, attempt);
const endAttempt = (p: Preview, attempt: number) => acts.recordRun(p, 'running', { attempt });

describe('resumePendingAllowances (TST-INS-029)', () => {
  it('an ended run with two pending payments: both paid, the run completed, ONE event with the counts; a second pass calls nobody', async () => {
    const s = await school();
    const a = await student(s);
    const b = await student(s);
    sim.pendingPayment(keyOf(s, a));
    sim.pendingPayment(keyOf(s, b));
    const r = await run(acts, s.scheduleId, DATE, uuidv7());
    expect(r).toMatchObject({ status: 'running', pending: 2 });
    expect(await ended(s)).toEqual([0]);
    expect(await events(s)).toHaveLength(0);
    const first = await pass();
    expect(first).toMatchObject({ paid: 2, failed: 0, notSent: 0, pending: 0, closed: [s.wf] });
    expect((await row(s, a))?.status).toBe('paid');
    expect((await row(s, b))?.status).toBe('paid');
    expect(await runRow(s)).toMatchObject({ status: 'completed', failures: 0 });
    expect(await events(s)).toEqual([{ institutionId: s.id, workflowId: s.wf, attempt: 0, status: 'completed', paid: '2', failures: '0', total: { minor: '5000', currency: 'USD' } }]);
    expect(await bal(a)).toBe(2_500n);
    const calls = sim.calls;
    const second = await pass();
    expect(second).toMatchObject({ paid: 0, closed: [] });
    expect(sim.calls).toBe(calls);
    expect(await events(s)).toHaveLength(1);
  });

  it('a LIVE run (no ended marker): the pending row is resolved but the run is not closed; the workflow\'s end then closes it once', async () => {
    const s = await school();
    const [a, b, c] = [await student(s), await student(s), await student(s)];
    const { p, attempt } = await begin(s);
    expect(p.memberCount).toBe(3);
    sim.pendingPayment(keyOf(s, a));
    expect((await pay(s, a, attempt)).status).toBe('pending');
    expect((await pay(s, b, attempt)).status).toBe('paid');
    const live = await pass();
    expect(live).toMatchObject({ paid: 1, closed: [] });
    expect((await row(s, a))?.status).toBe('paid');
    expect(await runRow(s)).toMatchObject({ status: 'running' });
    expect(await events(s)).toHaveLength(0);
    sim.pendingPayment(keyOf(s, c));
    expect((await pay(s, c, attempt)).status).toBe('pending');
    // Written, but the workflow has not ended: still not closed.
    expect(await pass()).toMatchObject({ paid: 1, closed: [] });
    expect(await runRow(s)).toMatchObject({ status: 'running' });
    expect(await ended(s)).toEqual([]);
    await row(s, c);
    // The workflow's end with every row final closes the run itself, once.
    const end = await endAttempt(p, attempt);
    expect(end).toMatchObject({ status: 'completed', paid: 3 });
    expect(await events(s)).toHaveLength(1);
    expect(await pass()).toMatchObject({ closed: [] });
    expect(await events(s)).toHaveLength(1);
    expect(await events(s)).toMatchObject([{ attempt: 0, paid: '3', failures: '0' }]);
  });

  it('the workflow ends with a pending row the pass later settles: closed once with the counts from the rows', async () => {
    const s = await school();
    const [a, b, c] = [await student(s), await student(s), await student(s)];
    const { p, attempt } = await begin(s);
    sim.pendingPayment(keyOf(s, a));
    await pay(s, a, attempt);
    await pay(s, b, attempt);
    expect(await pass()).toMatchObject({ paid: 1, closed: [] });
    sim.pendingPayment(keyOf(s, c));
    await pay(s, c, attempt);
    await endAttempt(p, attempt);
    expect(await ended(s)).toEqual([0]);
    expect(await pass()).toMatchObject({ paid: 1, closed: [s.wf] });
    expect(await events(s)).toMatchObject([{ attempt: 0, status: 'completed', paid: '3', failures: '0', total: { minor: '7500' } }]);
  });

  it('the marker with fewer rows than member_count is not closed; the missing row written final later closes it (no pending row left to find)', async () => {
    const s = await school();
    const a = await student(s);
    const b = await student(s);
    const { p, attempt } = await begin(s);
    sim.pendingPayment(keyOf(s, a));
    await pay(s, a, attempt);
    await endAttempt(p, attempt);
    expect(await pass()).toMatchObject({ paid: 1, closed: [] });
    expect(await runRow(s)).toMatchObject({ status: 'running' });
    expect(await events(s)).toHaveLength(0);
    await pay(s, b, attempt);
    expect(await pass()).toMatchObject({ paid: 0, closed: [s.wf] });
    expect(await runRow(s)).toMatchObject({ status: 'completed' });
    expect(await events(s)).toMatchObject([{ attempt: 0, paid: '2' }]);
  });

  it('MORE rows than member_count (a superseded attempt paid a student the latest did not list) and none pending: closed, the counts include that row', async () => {
    const s = await school();
    const a = await student(s);
    const b = await student(s);
    const first = await begin(s);
    expect(first.p.memberCount).toBe(2);
    await pay(s, b, first.attempt);
    sim.pendingPayment(keyOf(s, a));
    await pay(s, a, first.attempt);
    await endAttempt(first.p, first.attempt);
    await db.query(`update org.member set status = 'removed' where id = $1`, [b.enrolment]);
    await forgetMembers(s);
    const second = await begin(s);
    expect(second).toMatchObject({ attempt: 1, p: { memberCount: 1 } });
    await endAttempt(second.p, second.attempt);
    expect(await ended(s)).toEqual([0, 1]);
    expect(await pass()).toMatchObject({ paid: 1, closed: [s.wf] });
    expect(await events(s)).toMatchObject([{ attempt: 1, status: 'completed', paid: '2', failures: '0', total: { minor: '5000' } }]);
  });

  it('A RERUN AFTER A CLOSE: attempt 0 closes with one event; the rerun is not closed by attempt 0\'s marker; its own end closes it once with attempt 1', async () => {
    const s = await school();
    const a = await student(s);
    const b = await student(s);
    const zero = await begin(s);
    await pay(s, a, zero.attempt);
    await rowNoLeg(s, b, zero.attempt);
    await endAttempt(zero.p, zero.attempt);
    expect(await ended(s)).toEqual([0]);
    expect(await pass()).toMatchObject({ notSent: 1, closed: [s.wf] });
    expect(await runRow(s)).toMatchObject({ status: 'failed', failures: 1 });
    expect(await events(s)).toMatchObject([{ attempt: 0, status: 'failed', paid: '1', failures: '1' }]);
    // Finance reruns the date: attempt 1, running again, every row final with member_count rows present.
    const one = await begin(s);
    expect(one.attempt).toBe(1);
    expect(await runRow(s)).toMatchObject({ status: 'running' });
    expect(await pass()).toMatchObject({ closed: [] });
    expect(await runRow(s)).toMatchObject({ status: 'running' });
    expect(await events(s)).toHaveLength(1);
    // The rerun re-asks the not_sent row as a new payment under its key; the leg answers pending.
    sim.pendingPayment(keyOf(s, b));
    expect((await pay(s, b, one.attempt)).status).toBe('pending');
    await endAttempt(one.p, one.attempt);
    expect(await ended(s)).toEqual([0, 1]);
    expect(await runRow(s)).toMatchObject({ status: 'running' });
    expect(await pass()).toMatchObject({ paid: 1, closed: [s.wf] });
    expect(await runRow(s)).toMatchObject({ status: 'completed', failures: 0 });
    expect(await events(s)).toMatchObject([{ attempt: 0, status: 'failed' }, { attempt: 1, status: 'completed', paid: '2', failures: '0', total: { minor: '5000' } }]);
    expect(await pass()).toMatchObject({ closed: [] });
    expect(await events(s)).toHaveLength(2);
  });

  it('a pending row with NO transfer under its key: failed not_sent, no port call', async () => {
    const s = await school();
    const a = await student(s);
    const { p, attempt } = await begin(s);
    await rowNoLeg(s, a, attempt);
    await endAttempt(p, attempt);
    const calls = sim.calls;
    expect(await pass()).toMatchObject({ notSent: 1, closed: [s.wf] });
    expect(sim.calls).toBe(calls);
    expect(await row(s, a)).toMatchObject({ status: 'failed', error: 'not_sent' });
    expect(await runRow(s)).toMatchObject({ status: 'failed', failures: 1 });
  });

  it('THE RACE, one order: a rerun creates the leg after the worker\'s read; the re-check under the leg lock sees it and leaves the row', async () => {
    const s = await school();
    const a = await student(s);
    const { p, attempt } = await begin(s);
    await rowNoLeg(s, a, attempt);
    await endAttempt(p, attempt);
    let fired = false;
    const racing = Object.create(transfers) as TransferService;
    racing.byKey = async (key: string) => {
      const found = await transfers.byKey(key);
      if (!fired) {
        fired = true;
        // The rerun's leg: created and sent after the worker saw nothing.
        await creditPerDiem(deps, { key: keyOf(s, a), enrolmentId: a.enrolment, amount: usd(2_500n) }, NOW);
      }
      return found;
    };
    const r = await pass(NOW, 50, { ...deps, transfers: racing });
    expect(fired).toBe(true);
    expect(r).toMatchObject({ notSent: 0, failed: 0 });
    expect((await row(s, a))?.status).toBe('pending');
    expect(await bal(a)).toBe(2_500n);
    // The row follows the leg that is at the bank.
    expect(await pass()).toMatchObject({ paid: 1, closed: [s.wf] });
    expect((await row(s, a))?.status).toBe('paid');
  });

  it('THE RACE, the other order: the worker commits not_sent first; the rerun\'s bank call and recordPayment follow and the row ends paid, never failed over a leg', async () => {
    const s = await school();
    const a = await student(s);
    const zero = await begin(s);
    await rowNoLeg(s, a, zero.attempt);
    await endAttempt(zero.p, zero.attempt);
    expect(await pass()).toMatchObject({ notSent: 1 });
    expect((await row(s, a))?.status).toBe('failed');
    const one = await begin(s);
    expect((await pay(s, a, one.attempt)).status).toBe('paid');
    expect((await row(s, a))?.status).toBe('paid');
    expect(await bal(a)).toBe(2_500n);
    expect(await pass()).toMatchObject({ notSent: 0 });
    expect((await row(s, a))?.status).toBe('paid');
  });

  it('a row that is no longer pending when the not_sent update runs is left as it is', async () => {
    const s = await school();
    const a = await student(s);
    const { p, attempt } = await begin(s);
    await rowNoLeg(s, a, attempt);
    await endAttempt(p, attempt);
    const flipping = Object.create(transfers) as TransferService;
    flipping.byKey = async (key: string) => {
      const found = await transfers.byKey(key);
      await db.query(`update org.allowance_payment set status = 'paid' where transfer_key = $1`, [key]);
      return found;
    };
    const r = await pass(NOW, 50, { ...deps, transfers: flipping });
    expect(r.notSent).toBe(0);
    expect((await row(s, a))?.status).toBe('paid');
    expect((await row(s, a))?.error).toBeNull();
  });

  it('a schedule edited after the run: the retry uses the stored transfer\'s amount and settles', async () => {
    const s = await school();
    const a = await student(s);
    sim.pendingPayment(keyOf(s, a));
    await run(acts, s.scheduleId, DATE, uuidv7());
    await db.query('update org.allowance_schedule set amount_minor = 4000 where id = $1', [s.scheduleId]);
    expect(await pass()).toMatchObject({ paid: 1, closed: [s.wf] });
    expect((await row(s, a))?.status).toBe('paid');
    expect(await bal(a)).toBe(2_500n);
    expect((await events(s))[0]?.total).toEqual({ minor: '2500', currency: 'USD' });
  });

  it('PROVIDER_UNAVAILABLE stays pending (the run stays running, no event); the next pass pays', async () => {
    const s = await school();
    const a = await student(s);
    sim.down = true;
    await run(acts, s.scheduleId, DATE, uuidv7());
    expect((await row(s, a))?.status).toBe('pending');
    expect(await pass()).toMatchObject({ paid: 0, pending: 1, closed: [] });
    sim.down = false;
    expect((await row(s, a))?.status).toBe('pending');
    expect(await runRow(s)).toMatchObject({ status: 'running' });
    expect(await events(s)).toHaveLength(0);
    expect(await pass()).toMatchObject({ paid: 1, closed: [s.wf] });
    expect(await bal(a)).toBe(2_500n);
  });

  it('a stuck leg stays pending with its case; the run stays running, no event', async () => {
    const s = await school();
    const a = await student(s);
    sim.pendingPayment(keyOf(s, a));
    await run(acts, s.scheduleId, DATE, uuidv7());
    // The same leg, read by a port that never settles it, 25 hours on.
    const r = await pass(new Date(NOW.getTime() + 25 * 3_600_000), 50, { ...deps, port: Object.assign(Object.create(sim) as SpySim, { moveStatus: async () => ({ status: 'pending' as const }) }) });
    expect(r).toMatchObject({ paid: 0, pending: 1, closed: [] });
    expect((await row(s, a))?.status).toBe('pending');
    expect((await db.query('select 1 from ops.case where dedupe_key = $1', [`per-diem-credit:${keyOf(s, a)}`])).rowCount).toBe(1);
    expect(await runRow(s)).toMatchObject({ status: 'running' });
    expect(await events(s)).toHaveLength(0);
  });

  it('a leg now rejected INSUFFICIENT_FUNDS: failed with that reason, the run failed', async () => {
    const s = await school(1_000n);
    const a = await student(s);
    sim.down = true;
    await run(acts, s.scheduleId, DATE, uuidv7());
    sim.down = false;
    expect((await row(s, a))?.status).toBe('pending');
    expect(await pass()).toMatchObject({ failed: 1, paid: 0, closed: [s.wf] });
    expect(await row(s, a)).toMatchObject({ status: 'failed', error: 'INSUFFICIENT_FUNDS' });
    expect(await runRow(s)).toMatchObject({ status: 'failed', failures: 1 });
    expect(await events(s)).toMatchObject([{ attempt: 0, status: 'failed', paid: '0', failures: '1' }]);
    expect(await bal(a)).toBe(0n);
  });

  it('a leg still pending at the bank: stays pending, the run stays running, no event', async () => {
    const s = await school();
    const a = await student(s);
    sim.pendingPayment(keyOf(s, a));
    await run(acts, s.scheduleId, DATE, uuidv7());
    const still = Object.assign(Object.create(sim) as SpySim, { moveStatus: async () => ({ status: 'pending' as const }) });
    expect(await pass(NOW, 50, { ...deps, port: still })).toMatchObject({ paid: 0, pending: 1, closed: [] });
    expect((await row(s, a))?.status).toBe('pending');
    expect(await runRow(s)).toMatchObject({ status: 'running' });
    expect(await events(s)).toHaveLength(0);
  });

  it('a ledger-rail run\'s pending row is not touched', async () => {
    const s = await school();
    const a = await student(s);
    const wf = workflowId(s.scheduleId, '2026-12-11');
    await db.query(`insert into org.allowance_run (workflow_id, schedule_id, run_date, status, member_count, total_minor, currency) values ($1, $2, '2026-12-11', 'running', 1, 2500, 'USD')`, [wf, s.scheduleId]);
    await putMarker(db, { kind: 'allowance_rail', subjectId: s.scheduleId, seq: Math.floor(Date.parse('2026-12-11T00:00:00Z') / 86_400_000), value: 'ledger' });
    await db.query(`insert into org.allowance_payment (workflow_id, member_party_id, transfer_key, status, attempts) values ($1, $2, $3, 'pending', 1)`, [wf, a.party, transferKey(wf, a.party)]);
    const calls = sim.calls;
    const r = await pass();
    expect(r.notSent + r.paid + r.failed).toBe(0);
    expect(sim.calls).toBe(calls);
    const after = await db.query<{ status: string }>('select status from org.allowance_payment where workflow_id = $1', [wf]);
    expect(after.rows[0]?.status).toBe('pending');
  });

  it('limit is honoured, oldest updated_at first', async () => {
    const s = await school();
    const [a, b, c] = [await student(s), await student(s), await student(s)];
    const { attempt } = await begin(s);
    for (const st of [a, b, c]) await rowNoLeg(s, st, attempt);
    // c is the oldest, then a, then b.
    const stamp = (st: Student, at: string) => db.query('update org.allowance_payment set updated_at = $3 where workflow_id = $1 and member_party_id = $2', [s.wf, st.party, at]);
    await stamp(c, '2026-12-01T00:00:00Z');
    await stamp(a, '2026-12-02T00:00:00Z');
    await stamp(b, '2026-12-03T00:00:00Z');
    expect(await pass(NOW, 2)).toMatchObject({ notSent: 2 });
    expect((await row(s, c))?.status).toBe('failed');
    expect((await row(s, a))?.status).toBe('failed');
    expect((await row(s, b))?.status).toBe('pending');
  });

  it('blocked rows rotate and open one case each: with limit 2 and two older blocked rows, the good row is resumed on the next pass', async () => {
    const s = await school();
    const [x, y, good] = [await student(s), await student(s), await student(s)];
    const { attempt } = await begin(s);
    await rowNoLeg(s, x, attempt);
    await rowNoLeg(s, y, attempt);
    // A transfer the ledger path made under their keys: this worker never drives it.
    for (const st of [x, y]) await transfers.create({ idempotencyKey: keyOf(s, st), kind: 'allowance', toPartyId: st.party, amount: usd(2_500n) }, NOW);
    sim.pendingPayment(keyOf(s, good));
    await pay(s, good, attempt);
    const stamp = (st: Student, at: string) => db.query('update org.allowance_payment set updated_at = $3 where workflow_id = $1 and member_party_id = $2', [s.wf, st.party, at]);
    await stamp(x, '2026-12-01T00:00:00Z');
    await stamp(y, '2026-12-02T00:00:00Z');
    await stamp(good, '2026-12-03T00:00:00Z');
    const first = await pass(NOW, 2);
    expect(first).toMatchObject({ paid: 0, pending: 2 });
    expect((await row(s, x))?.status).toBe('pending');
    expect((await row(s, y))?.status).toBe('pending');
    expect(await pass(NOW, 2)).toMatchObject({ paid: 1 });
    expect((await row(s, good))?.status).toBe('paid');
    await pass(NOW, 2);
    for (const st of [x, y]) {
      const cases = await db.query<{ severity: string; payload: Record<string, unknown> }>('select severity, payload from ops.case where kind = $1 and dedupe_key = $2', [RESUME_BLOCKED_CASE, resumeBlockedKey(keyOf(s, st))]);
      expect(cases.rows).toHaveLength(1);
      expect(cases.rows[0]).toMatchObject({ severity: 'high', payload: { transferKey: keyOf(s, st), reason: 'ledger_transfer' } });
      expect((await row(s, st))?.status).toBe('pending');
    }
  });

  it('the close scan skips runs that cannot close: more than limit still-pending runs never hide a run that crashed before closing', async () => {
    const still = Object.assign(Object.create(sim) as SpySim, { moveStatus: async () => ({ status: 'pending' as const }) });
    const stuckDeps = { ...deps, port: still };
    for (let i = 0; i < 3; i += 1) {
      const t = await school();
      const st = await student(t);
      sim.pendingPayment(keyOf(t, st));
      await run(acts, t.scheduleId, DATE, uuidv7());
    }
    // The last run: its leg settled and its row is paid, but the worker crashed before closing it.
    const c = await school();
    const ca = await student(c);
    sim.pendingPayment(keyOf(c, ca));
    await run(acts, c.scheduleId, DATE, uuidv7());
    await creditPerDiem(deps, { key: keyOf(c, ca), enrolmentId: ca.enrolment, amount: usd(2_500n) }, NOW);
    await acts.recordPayment(c.wf, ca.party, keyOf(c, ca), 'paid', 1);
    expect((await row(c, ca))?.status).toBe('paid');
    expect(await runRow(c)).toMatchObject({ status: 'running' });
    const r = await pass(NOW, 2, stuckDeps);
    expect(r.closed).toEqual([c.wf]);
    expect(await runRow(c)).toMatchObject({ status: 'completed' });
    expect(await events(c)).toMatchObject([{ attempt: 0, paid: '1' }]);
  });
});

describe('a `created` leg that can no longer start is ended by the pass (T-2118, TST-INS-029, TST-INS-003)', () => {
  type Cause = 'MEMBER_CLOSED' | 'home_changed';
  const close = (party: string) =>
    db.query(`insert into identity.user_account (party_id, phone_index, phone_sealed, status, created_at) values ($1, $2, $2, 'closed', $3)`, [party, Buffer.from(party.replaceAll('-', ''), 'hex'), NOW]);
  /** The institution's home answers another chapter than the one the legs were made against. */
  const moved = (): ResumeDeps => ({ ...deps, homeOf: async () => 'h:another-home' });
  /** Makes the cause hold, and answers the deps the pass runs with. */
  const causes: Record<Cause, (st: Student) => Promise<ResumeDeps>> = {
    MEMBER_CLOSED: async (st) => {
      await close(st.party);
      return deps;
    },
    home_changed: async () => moved(),
  };
  const both: Cause[] = ['MEMBER_CLOSED', 'home_changed'];
  const legOf = async (key: string) => (await db.query<{ state: string; failure_code: string | null }>('select state, failure_code from ops.transfer where idempotency_key = $1', [key])).rows[0];
  const written = async () =>
    (await db.query<Record<string, string>>(`select (select count(*) from ops.case)::text as cases, (select count(*) from ops.outbox)::text as outbox, (select count(*) from ops.transfer_event)::text as events, (select count(*) from ledger.journal)::text as journals`)).rows[0]!;
  /** A pending row whose leg is `created`: the attempt ended between the create and the submit. */
  async function createdLeg(s: School, st: Student, attempt: number) {
    await transfers.create({ idempotencyKey: keyOf(s, st), kind: 'allowance', toPartyId: st.party, amount: usd(2_500n), note: creditNote(st.enrolment, s.home) }, NOW);
    await rowNoLeg(s, st, attempt);
  }
  /** A run of one student, its attempt ended with that leg still `created`. */
  async function oneWaiting() {
    const s = await school();
    const a = await student(s);
    const { p, attempt } = await begin(s);
    await createdLeg(s, a, attempt);
    await endAttempt(p, attempt);
    return { s, a };
  }

  it.each(both)('%s: the transfer and the row end failed with that code, the run closes with one event, no bank call, no journal, no case', async (cause) => {
    const { s, a } = await oneWaiting();
    const d = await causes[cause](a);
    const [calls, before] = [sim.calls, await written()];
    expect(await pass(NOW, 50, d)).toMatchObject({ paid: 0, failed: 1, notSent: 0, pending: 0, closed: [s.wf] });
    expect(await legOf(keyOf(s, a))).toEqual({ state: 'failed', failure_code: cause });
    expect(await row(s, a)).toEqual({ status: 'failed', error: cause });
    expect(await runRow(s)).toMatchObject({ status: 'failed', failures: 1 });
    expect(await events(s)).toMatchObject([{ attempt: 0, status: 'failed', paid: '0', failures: '1' }]);
    expect(sim.calls).toBe(calls);
    const after = await written();
    expect([after['cases'], after['journals']]).toEqual([before['cases'], before['journals']]);
    expect(await bal(a)).toBe(0n);
    expect(await pass(NOW, 50, d)).toMatchObject({ paid: 0, failed: 0, pending: 0, closed: [] });
    expect(await written()).toEqual(after);
    expect(await events(s)).toHaveLength(1);
  });

  it('both causes at once: the closed member is the one answered', async () => {
    const { s, a } = await oneWaiting();
    await close(a.party);
    expect(await pass(NOW, 50, moved())).toMatchObject({ failed: 1 });
    expect(await legOf(keyOf(s, a))).toEqual({ state: 'failed', failure_code: 'MEMBER_CLOSED' });
    expect(await row(s, a)).toEqual({ status: 'failed', error: 'MEMBER_CLOSED' });
  });

  it.each(both)('%s: a leg already at the bank is not ended; it goes on and is paid once', async (cause) => {
    const s = await school();
    const a = await student(s);
    const { p, attempt } = await begin(s);
    sim.pendingPayment(keyOf(s, a));
    await creditPerDiem(deps, { key: keyOf(s, a), enrolmentId: a.enrolment, amount: usd(2_500n) }, NOW);
    await rowNoLeg(s, a, attempt);
    await endAttempt(p, attempt);
    expect(await legOf(keyOf(s, a))).toMatchObject({ state: 'submitted' });
    const d = await causes[cause](a);
    expect(await pass(NOW, 50, d)).toMatchObject({ paid: 1, failed: 0, closed: [s.wf] });
    expect(await legOf(keyOf(s, a))).toEqual({ state: 'settled', failure_code: null });
    expect(await bal(a)).toBe(2_500n);
  });

  it('a `submitted` leg with no payment ref and a changed home is not ended: it stays with its stuck case', async () => {
    const { s, a } = await oneWaiting();
    await transfers.apply((await transfers.byKey(keyOf(s, a)))!.id, 'submit', NOW);
    expect(await pass(NOW, 50, moved())).toMatchObject({ failed: 0, pending: 1, closed: [] });
    expect(await legOf(keyOf(s, a))).toEqual({ state: 'submitted', failure_code: null });
    expect((await row(s, a))?.status).toBe('pending');
    expect((await db.query('select 1 from ops.case where dedupe_key = $1', [`per-diem-credit:${keyOf(s, a)}`])).rowCount).toBe(1);
  });

  it('a submit that lands between the pass\'s read and its end holds: the leg is not ended', async () => {
    const { s, a } = await oneWaiting();
    const racing = Object.create(transfers) as TransferService;
    racing.apply = async (id, event, at, extra) => {
      if (event === 'fail') await transfers.apply(id, 'submit', at);
      return transfers.apply(id, event, at, extra);
    };
    expect(await pass(NOW, 50, { ...moved(), transfers: racing })).toMatchObject({ failed: 0, pending: 1, closed: [] });
    expect(await legOf(keyOf(s, a))).toEqual({ state: 'submitted', failure_code: null });
    expect((await row(s, a))?.status).toBe('pending');
  });

  it('a `created` leg with no cause is sent and paid once', async () => {
    const { s, a } = await oneWaiting();
    expect(await pass()).toMatchObject({ paid: 1, failed: 0, closed: [s.wf] });
    expect(await legOf(keyOf(s, a))).toEqual({ state: 'settled', failure_code: null });
    const calls = sim.calls;
    await pass();
    expect(sim.calls).toBe(calls);
    expect(await bal(a)).toBe(2_500n);
  });

  it('a home that reads undefined is not a changed home: the leg stays `created` and the row pending with its case', async () => {
    const { s, a } = await oneWaiting();
    expect(await pass(NOW, 50, { ...deps, homeOf: async () => undefined })).toMatchObject({ failed: 0, pending: 1, closed: [] });
    expect(await legOf(keyOf(s, a))).toEqual({ state: 'created', failure_code: null });
    expect((await row(s, a))?.status).toBe('pending');
    const cases = await db.query<{ payload: Record<string, unknown> }>('select payload from ops.case where dedupe_key = $1', [resumeBlockedKey(keyOf(s, a))]);
    expect(cases.rows).toMatchObject([{ payload: { reason: 'FEATURE_OFF' } }]);
  });

  const failingReads: [string, () => ResumeDeps][] = [
    ['the home', () => ({ ...deps, homeOf: async () => Promise.reject(new Error('the read failed')) })],
    [
      'the member',
      () => {
        const failing = Object.create(db) as TestDatabase;
        failing.query = async (sql, params) => (sql.includes('identity.user_account') ? Promise.reject(new Error('the read failed')) : db.query(sql, params));
        return { ...deps, db: failing };
      },
    ],
  ];
  it.each(failingReads)('a failed read of %s ends nothing: the leg stays `created` and the row pending', async (_what, broken) => {
    const { s, a } = await oneWaiting();
    await expect(pass(NOW, 50, broken())).rejects.toThrow('the read failed');
    expect(await legOf(keyOf(s, a))).toEqual({ state: 'created', failure_code: null });
    expect((await row(s, a))?.status).toBe('pending');
    expect(await runRow(s)).toMatchObject({ status: 'running' });
  });

  it('a leg past `created` is resumed without the home being read', async () => {
    const s = await school();
    const a = await student(s);
    const { p, attempt } = await begin(s);
    sim.pendingPayment(keyOf(s, a));
    await creditPerDiem(deps, { key: keyOf(s, a), enrolmentId: a.enrolment, amount: usd(2_500n) }, NOW);
    await rowNoLeg(s, a, attempt);
    await endAttempt(p, attempt);
    expect(await pass(NOW, 50, failingReads[0]![1]())).toMatchObject({ paid: 1, closed: [s.wf] });
  });

  it('with `wallet.perDiem` off the pass ends nothing; with it on again the leg is decided', async () => {
    const { s, a } = await oneWaiting();
    await close(a.party);
    const off = new StaticFlags(undefined, { 'wallet.perDiem': false });
    expect(await pass(NOW, 50, { ...deps, flags: off })).toMatchObject({ failed: 0, pending: 1, closed: [] });
    expect(await legOf(keyOf(s, a))).toEqual({ state: 'created', failure_code: null });
    expect((await row(s, a))?.status).toBe('pending');
    expect(await pass()).toMatchObject({ failed: 1, closed: [s.wf] });
  });

  it('one paid row and one ended row: the run closes failed with paid 1 and failures 1; not before its latest attempt ended', async () => {
    const s = await school();
    const [a, b] = [await student(s), await student(s)];
    const { p, attempt } = await begin(s);
    await pay(s, a, attempt);
    await createdLeg(s, b, attempt);
    await close(b.party);
    expect(await pass()).toMatchObject({ failed: 1, closed: [] });
    expect(await runRow(s)).toMatchObject({ status: 'running' });
    expect(await events(s)).toHaveLength(0);
    await endAttempt(p, attempt);
    expect(await runRow(s)).toMatchObject({ status: 'failed', failures: 1 });
    expect(await events(s)).toMatchObject([{ attempt: 0, status: 'failed', paid: '1', failures: '1', total: { minor: '2500' } }]);
  });

  it('a run whose latest attempt ended with a paid row and a `created` one closes on the pass', async () => {
    const s = await school();
    const [a, b] = [await student(s), await student(s)];
    const { p, attempt } = await begin(s);
    await pay(s, a, attempt);
    await createdLeg(s, b, attempt);
    await endAttempt(p, attempt);
    await close(b.party);
    expect(await pass()).toMatchObject({ failed: 1, closed: [s.wf] });
    expect(await events(s)).toMatchObject([{ attempt: 0, status: 'failed', paid: '1', failures: '1' }]);
  });
});

describe('a ledger run that stopped part way is brought to its end (T-2176, TST-INS-003, TST-INS-008, TST-LED-001)', () => {
  const LATER = new Date(NOW.getTime() + ALLOWANCE_ATTEMPT_STALE_MS);
  const ILS = money(20_000n, 'ILS');
  const take = (at = LATER, limit = 50, d: { db: TestDatabase } = { db }) => closeStoppedLedgerRuns(d, at, limit);
  beforeEach(() => {
    ledgerClock = NOW;
  });

  /** A started ledger run of `count` students, paid from the institution's credit line. */
  async function started(count = 3) {
    n += 1;
    const [institutionId, scheduleId] = [uuidv7(), uuidv7()];
    await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [institutionId]);
    await decideKyb(db, institutionId);
    await db.query(`insert into ops.institution_credit_limit (id, institution_id, currency, limit_minor, approval_id, set_at) values ($1, $2, 'ILS', 10000000, $3, $4)`, [uuidv7(), institutionId, uuidv7(), NOW]);
    const parties: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const party = uuidv7();
      parties.push(party);
      await accounts.provisionMember(party);
      await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [uuidv7(), institutionId, party]);
    }
    await db.query(`insert into org.allowance_schedule (id, institution_id, name, amount_minor, currency, cadence, member_filter, created_by) values ($1, $2, 'Weekly', 20000, 'ILS', 'weekly', '[]', $3)`, [scheduleId, institutionId, uuidv7()]);
    const p = await preview(ledgerActs, scheduleId, DATE);
    const attempt = await ledgerActs.startRun(p);
    const members = p.members.map((m) => m.memberPartyId);
    const key = (i: number) => transferKey(p.workflowId, members[i]!);
    const send = (i: number, by = attempt) => ledgerActs.payMember(p.workflowId, key(i), members[i]!, ILS, by);
    return { institutionId, scheduleId, p, wf: p.workflowId, attempt, members, key, send };
  }
  type Started = Awaited<ReturnType<typeof started>>;
  /** Paid and recorded. */
  async function paidFully(x: Started, i: number) {
    await x.send(i);
    await ledgerActs.recordPayment(x.wf, x.members[i]!, x.key(i), 'paid', 1, (await transfers.byKey(x.key(i)))!.journalId, undefined, x.attempt);
  }
  /** The transfer as an attempt that ended before its journal left it. */
  async function opened(x: Started, i: number, submit = true) {
    const t = await transfers.create({ idempotencyKey: x.key(i), kind: 'allowance', toPartyId: x.members[i]!, amount: ILS }, NOW);
    if (submit) await transfers.apply(t.id, 'submit', NOW);
    return t;
  }
  /** The transfer as an attempt that ended after its journal and before the settle left it. */
  async function posted(x: Started, i: number) {
    const t = await opened(x, i);
    const [master, wallet] = [await accounts.institutionAccount(x.institutionId, 'ILS'), await accounts.memberAccount(x.members[i]!, 'wallet', 'ILS')];
    return ledger.post({ idempotencyKey: `${x.key(i)}:settle`, kind: 'allowance', transferId: t.id, effectiveAt: NOW, postings: [{ accountId: master, currency: 'ILS', amountMinor: ILS.minor }, { accountId: wallet, currency: 'ILS', amountMinor: -ILS.minor }] });
  }
  const runOf = async (x: Started) => (await db.query<{ status: string; failures: number }>('select status, failures from org.allowance_run where workflow_id = $1', [x.wf])).rows[0]!;
  const rowsOf = async (x: Started) =>
    (await db.query<{ member_party_id: string; status: string; error: string | null; journal_id: string | null }>('select member_party_id, status, error, journal_id from org.allowance_payment where workflow_id = $1', [x.wf])).rows
      .map((r) => [x.members.indexOf(r.member_party_id), r.status, r.error] as const)
      .sort((a, b) => a[0] - b[0]);
  const legs = async (x: Started) => Promise.all(x.members.map(async (_m, i) => (await transfers.byKey(x.key(i)))?.state));
  /** What the ledger moved to the run's students. */
  const moved = async (x: Started) =>
    BigInt((await db.query<{ total: string }>(`select coalesce(sum(p.amount_minor), 0)::text as total from ledger.posting p join ledger.journal j on j.id = p.journal_id where starts_with(j.idempotency_key, $1) and p.amount_minor > 0`, [`${x.wf}:`])).rows[0]!.total);
  const sent = async (x: Started) => (await db.query<{ payload: Record<string, unknown> }>(`select payload from ops.outbox where type = 'allowance.run.completed' and payload->>'workflowId' = $1`, [x.wf])).rows.map((r) => r.payload);
  const snapshot = async (x: Started) =>
    [
      (await db.query('select member_party_id, status, error, updated_at from org.allowance_payment where workflow_id = $1 order by member_party_id', [x.wf])).rows,
      (await db.query(`select (select count(*) from ops.transfer_event)::int as events, (select count(*) from ops.outbox)::int as outbox, (select count(*) from ledger.journal)::int as journals`)).rows,
      (await db.query('select status, failures, completed_at from org.allowance_run where workflow_id = $1', [x.wf])).rows,
    ] as const;
  const counted = (x: Started, status: string, paid: number, failures: number) => [{ institutionId: x.institutionId, workflowId: x.wf, status, paid: String(paid), failures: String(failures), total: { minor: String(ILS.minor * BigInt(paid)), currency: 'ILS' } }];

  it('stopped before the first payment: the run closes failed with every student counted, nothing moves, ONE event', async () => {
    const x = await started();
    expect(await take()).toEqual({ paid: 0, notSent: 0, closed: [x.wf] });
    expect(await runOf(x)).toEqual({ status: 'failed', failures: 3 });
    expect(await rowsOf(x)).toEqual([]);
    expect(await moved(x)).toBe(0n);
    expect(await sent(x)).toEqual(counted(x, 'failed', 0, 3));
  });

  it('stopped between two payments: what has a journal is recorded paid, what has none ends unsent, the rest is counted; a second pass changes nothing', async () => {
    const x = await started(5);
    await paidFully(x, 0);
    await posted(x, 1);
    await opened(x, 2);
    await opened(x, 3, false);
    expect(await take()).toEqual({ paid: 1, notSent: 2, closed: [x.wf] });
    expect(await rowsOf(x)).toEqual([[0, 'paid', null], [1, 'paid', null], [2, 'failed', 'run_stopped'], [3, 'failed', 'run_stopped']]);
    expect(await legs(x)).toEqual(['settled', 'settled', 'failed', 'failed', undefined]);
    expect((await transfers.byKey(x.key(2)))!.failureCode).toBe(RUN_STOPPED);
    expect(await runOf(x)).toEqual({ status: 'failed', failures: 3 });
    expect(await moved(x)).toBe(2n * ILS.minor);
    expect(await sent(x)).toEqual(counted(x, 'failed', 2, 3));
    const after = await snapshot(x);
    expect(await take()).toEqual({ paid: 0, notSent: 0, closed: [] });
    expect(await snapshot(x)).toEqual(after);
  });

  it('stopped after the last payment and before the close: the run closes completed, and the ledger holds the paid count', async () => {
    const x = await started();
    await paidFully(x, 0);
    await x.send(1);
    await posted(x, 2);
    expect(await take()).toEqual({ paid: 2, notSent: 0, closed: [x.wf] });
    expect(await runOf(x)).toEqual({ status: 'completed', failures: 0 });
    expect(await legs(x)).toEqual(['settled', 'settled', 'settled']);
    const rows = await db.query('select 1 from org.allowance_payment p join ledger.journal j on j.id = p.journal_id and j.idempotency_key = p.transfer_key || $2 where p.workflow_id = $1', [x.wf, ':settle']);
    expect(rows.rowCount).toBe(3);
    expect(await moved(x)).toBe(3n * ILS.minor);
    expect(await sent(x)).toEqual(counted(x, 'completed', 3, 0));
  });

  it('a run younger than an attempt may take is left; a new attempt resets the age', async () => {
    const x = await started(1);
    await opened(x, 0);
    expect(await take(new Date(LATER.getTime() - 1))).toEqual({ paid: 0, notSent: 0, closed: [] });
    expect(await legs(x)).toEqual(['submitted']);
    ledgerClock = LATER;
    expect(await ledgerActs.startRun(x.p)).toBe(1);
    expect(await take()).toEqual({ paid: 0, notSent: 0, closed: [] });
    expect(await runOf(x)).toMatchObject({ status: 'running' });
    expect(await take(new Date(LATER.getTime() + ALLOWANCE_ATTEMPT_STALE_MS))).toMatchObject({ closed: [x.wf] });
  });

  it('a run with no attempt marker is aged by its own start', async () => {
    const x = await started(1);
    const wf = workflowId(x.scheduleId, '2026-12-17');
    await db.query(`insert into org.allowance_run (workflow_id, schedule_id, run_date, status, member_count, total_minor, currency, started_at) values ($1, $2, '2026-12-17', 'running', 1, 20000, 'ILS', $3)`, [wf, x.scheduleId, NOW]);
    expect((await take(new Date(LATER.getTime() - 1))).closed).not.toContain(wf);
    expect((await take()).closed).toContain(wf);
  });

  it('the attempt the pass took starts no payment after it, and an earlier attempt neither: that one leaves its transfer to the later start', async () => {
    const x = await started(2);
    ledgerClock = LATER;
    const second = await ledgerActs.startRun(x.p);
    await take(new Date(LATER.getTime() + ALLOWANCE_ATTEMPT_STALE_MS));
    for (const [i, by] of [[0, second], [1, x.attempt]] as const) await expect(x.send(i, by)).rejects.toBeInstanceOf(AttemptSuperseded);
    expect(await legs(x)).toEqual(['failed', 'submitted']);
    expect(await moved(x)).toBe(0n);
    expect(await runOf(x)).toEqual({ status: 'failed', failures: 2 });
  });

  it('a transfer posted after its attempt was refused is never failed by that attempt', async () => {
    const x = await started(1);
    await take();
    // The journal arrives between the refused posting and what the attempt does about it.
    const racing = Object.assign(Object.create(db) as TestDatabase, {
      transaction: <T,>(fn: Parameters<TestDatabase['transaction']>[0]) =>
        (db.transaction(fn) as Promise<T>).catch(async (e: unknown) => {
          if (e instanceof AttemptSuperseded) {
            const t = (await transfers.byKey(x.key(0)))!;
            const [master, wallet] = [await accounts.institutionAccount(x.institutionId, 'ILS'), await accounts.memberAccount(x.members[0]!, 'wallet', 'ILS')];
            await ledger.post({ idempotencyKey: `${x.key(0)}:settle`, kind: 'allowance', transferId: t.id, effectiveAt: NOW, postings: [{ accountId: master, currency: 'ILS', amountMinor: ILS.minor }, { accountId: wallet, currency: 'ILS', amountMinor: -ILS.minor }] });
          }
          throw e;
        }),
    });
    const acting = new PostgresAllowanceActivities(racing, new PostgresLedger(racing), accounts, new ApprovalService(db), transfers, new InstitutionCredit(db, new ApprovalService(db), new AuditService(db), new KybGate(new InstitutionKyb(db, new ApprovalService(db), new AuditService(db)))), () => NOW);
    await expect(acting.payMember(x.wf, x.key(0), x.members[0]!, ILS, x.attempt)).rejects.toBeInstanceOf(AttemptSuperseded);
    expect(await legs(x)).toEqual(['submitted']);
    expect(await moved(x)).toBe(ILS.minor);
  });

  it('a later start of the same date: an ended payment stays ended with nothing posted, a student with none is paid once', async () => {
    const x = await started(2);
    await opened(x, 0);
    await take();
    ledgerClock = LATER;
    const second = await ledgerActs.startRun(x.p);
    await expect(x.send(0, second)).rejects.toBeInstanceOf(PaymentRejected);
    expect(await x.send(1, second)).toMatchObject({ status: 'paid' });
    expect(await legs(x)).toEqual(['failed', 'settled']);
    expect(await moved(x)).toBe(ILS.minor);
    // That start stopped too: it is closed again, and the run keeps its one event.
    await take(new Date(LATER.getTime() + ALLOWANCE_ATTEMPT_STALE_MS));
    expect(await runOf(x)).toMatchObject({ status: 'failed' });
    expect(await sent(x)).toHaveLength(1);
  });

  it('a transfer the pass ends between its create and its submit is not sent: the attempt ends superseded', async () => {
    const x = await started(1);
    const racing = Object.create(transfers) as TransferService;
    racing.apply = async (id, event, at, extra) => {
      if (event === 'submit') await take();
      return transfers.apply(id, event, at, extra);
    };
    const acting = new PostgresAllowanceActivities(db, ledger, accounts, new ApprovalService(db), racing, new InstitutionCredit(db, new ApprovalService(db), new AuditService(db), new KybGate(new InstitutionKyb(db, new ApprovalService(db), new AuditService(db)))), () => NOW);
    await expect(acting.payMember(x.wf, x.key(0), x.members[0]!, ILS, x.attempt)).rejects.toBeInstanceOf(AttemptSuperseded);
    expect(await legs(x)).toEqual(['failed']);
    expect(await moved(x)).toBe(0n);
  });

  it('a row beyond the last start\'s member count is counted: an ended payment of a student it did not list keeps the run failed', async () => {
    const x = await started(2);
    await opened(x, 1);
    await db.query(`update org.member set status = 'removed' where institution_id = $1 and member_party_id = $2`, [x.institutionId, x.members[1]!]);
    ledgerClock = LATER;
    const again = await preview(ledgerActs, x.scheduleId, DATE);
    expect(again.memberCount).toBe(1);
    const second = await ledgerActs.startRun(again);
    await x.send(0, second);
    await take(new Date(LATER.getTime() + ALLOWANCE_ATTEMPT_STALE_MS));
    expect(await runOf(x)).toEqual({ status: 'failed', failures: 1 });
    expect(await sent(x)).toMatchObject([{ paid: '1', failures: '1' }]);
  });

  it('a run another pass closed between the read and the lock is left as it is', async () => {
    const x = await started(1);
    const racing = Object.assign(Object.create(db) as TestDatabase, {
      transaction: async <T,>(fn: Parameters<TestDatabase['transaction']>[0]) => {
        await db.query(`update org.allowance_run set status = 'completed' where workflow_id = $1`, [x.wf]);
        return db.transaction(fn) as Promise<T>;
      },
    });
    expect((await take(LATER, 50, { db: racing })).closed).toEqual([]);
    expect(await runOf(x)).toEqual({ status: 'completed', failures: 0 });
    expect(await sent(x)).toEqual([]);
  });

  it('a per-diem run is not taken by this pass, and a per-diem leg is never ended by it', async () => {
    const s = await school();
    const a = await student(s);
    await begin(s);
    expect((await take()).closed).not.toContain(s.wf);
    expect(await runRow(s)).toMatchObject({ status: 'running' });
    const x = await started(1);
    await transfers.create({ idempotencyKey: x.key(0), kind: 'allowance', toPartyId: x.members[0]!, amount: ILS, note: creditNote(a.enrolment, s.home) }, NOW);
    expect(await take()).toMatchObject({ notSent: 0, closed: [x.wf] });
    expect(await legs(x)).toEqual(['created']);
  });

  it('oldest first within the limit, and a run that fails to close never stops the others: the error is raised after the pass', async () => {
    const [one, two] = [await started(1), await started(1)];
    await db.query('update org.allowance_run set started_at = $2 where workflow_id = $1', [two.wf, new Date(NOW.getTime() - 1)]);
    expect((await take(LATER, 1)).closed).toEqual([two.wf]);
    const three = await started(1);
    let first = true;
    const flaky = Object.assign(Object.create(db) as TestDatabase, {
      transaction: async <T,>(fn: Parameters<TestDatabase['transaction']>[0]) => {
        if (first) {
          first = false;
          throw new Error('connection reset');
        }
        return db.transaction(fn) as Promise<T>;
      },
    });
    await expect(take(LATER, 50, { db: flaky })).rejects.toThrow('connection reset');
    expect([(await runOf(one)).status, (await runOf(three)).status].sort()).toEqual(['failed', 'running']);
  });
});
