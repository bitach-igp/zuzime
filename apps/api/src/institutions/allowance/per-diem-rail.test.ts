// TST-INS-029 (T-1291, REQ-INS-029): `payMember` on a per-diem run pays through `creditPerDiem`. Over PGlite, the MemberAccountSimulator
// (a spy counts its moves) and the real `perDiemHome` over a seeded approved own-entity link. A leg that may still land is `pending`, never
// `failed`; a bank refusal is final for its key; nothing is ever posted to the ledger. Money asserts compare bigint.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { MemberAccountError, MemberAccountSimulator, type MoveInput, type MoveResult, type MoveStatusView } from '@zuz/ports';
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
import type { StepUpService } from '../../auth/step-up.ts';
import { allowanceRunHandlers } from '../allowance-runs.ts';
import { perDiemHome } from '../../wallet/per-diem-home.ts';
import { InstitutionCredit } from '../credit.ts';
import { KybGate } from '../kyb-gate.ts';
import { InstitutionKyb } from '../kyb.ts';
import { InstitutionUsBanking } from '../us-banking.ts';
import { MEMBERS_KIND, PostgresAllowanceActivities, paymentConflictKey, PAYMENT_CONFLICT_CASE } from './activities.ts';
import { resumePendingAllowances } from './resume.ts';
import { preview, run, transferKey, workflowId, type Preview } from './workflow.ts';

const NOW = new Date('2026-12-08T08:00:00Z');
const PROVIDER = 'simulator';
const usd = (minor: bigint) => money(minor, 'USD');
const DATE = '2026-12-10';

class SpySim extends MemberAccountSimulator {
  moves: { input: MoveInput; key: string }[] = [];
  down = false;
  statusOverride: (() => MoveStatusView) | undefined;
  override async move(input: MoveInput, key: string): Promise<MoveResult> {
    this.moves.push({ input, key });
    if (this.down) throw new MemberAccountError('PROVIDER_UNAVAILABLE', 'Simulated outage');
    return super.move(input, key);
  }
  override async moveStatus(ref: string) {
    return this.statusOverride?.() ?? super.moveStatus(ref);
  }
}

let db: TestDatabase;
let host: SimulatorHost;
let banking: InstitutionUsBanking;
let acts: PostgresAllowanceActivities;
let transfers: TransferService;
let sim: SpySim;
let flagOn = true;
/** An institution whose home answers another chapter from here on. */
const movedHomes = new Map<string, string>();
let clock = NOW;
let n = 0;
/** The finance stop of a school's schedule: `stopped`, or the refusal's status and reason. */
let stop: (s: { id: string; scheduleId: string }) => Promise<string>;
/** One pass of the resume worker, `minutes` after NOW. */
let resume: () => Promise<unknown>;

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
  sim = new SpySim();
  const flags = { isOn: async (k: string) => k === 'wallet.perDiem' && flagOn, keys: () => ['wallet.perDiem'] } as unknown as StaticFlags;
  const credit = new InstitutionCredit(db, approvals, audit, kyb);
  const realHome = perDiemHome({ banking, kyb, provider: PROVIDER });
  const homeOf: typeof realHome = async (institutionId, client) => movedHomes.get(institutionId) ?? realHome(institutionId, client);
  acts = new PostgresAllowanceActivities(db, ledger, accounts, approvals, transfers, credit, () => clock, {
    flags,
    port: sim,
    provider: PROVIDER,
    kyb,
    homeOf,
  });
  stop = async (s) => {
    const handlers = allowanceRunHandlers({ activities: acts, credit, flags: new StaticFlags(undefined, { 'institutions.money': true }), staffOf: async () => ({ institutionId: s.id, role: 'finance' }), db, identity: { findUsers: async () => new Map() }, stepUp: {} as StepUpService, audit });
    const r = await handlers.stopAllowanceSchedule({ method: 'POST', path: '', params: { id: s.id, scheduleId: s.scheduleId }, query: {}, headers: {}, body: undefined, principal: { partyId: uuidv7(NOW), roles: ['org_finance'], sessionId: 's', deviceId: 'web' }, traceId: 't', now: clock });
    const body = r.body as { status?: string | number; reason?: string };
    return r.status === 200 ? String(body.status) : `${r.status} ${body.reason}`;
  };
  resume = () => resumePendingAllowances({ db, flags, transfers, port: sim, provider: PROVIDER, homeOf, payments: acts }, clock);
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
  account: string | undefined;
}

/** An institution with an approved own-entity link (so a real home), a funded home, and a USD 25.00 schedule over every active member. */
async function school(funds = 10_000n, date = DATE): Promise<School> {
  n += 1;
  const id = uuidv7(NOW);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [id]);
  await decideKyb(db, id);
  await banking.link(id, uuidv7(NOW), { holder: 'institution', usEntity: { legalName: `ent_ok Friends ${n}`, ein: '12-3456789' } }, `own-link-${n}-0001`, '198.51.100.4', NOW);
  const ref = (await banking.account(id))!.ref!;
  await banking.onProviderApplication(ref, host.simulators['institution-banking'].decide(ref), NOW);
  const home = `h:${ref}`;
  if (funds > 0n) sim.fundHome(home, usd(funds));
  const scheduleId = uuidv7();
  await db.query(`insert into org.allowance_schedule (id, institution_id, name, amount_minor, currency, cadence, member_filter, created_by) values ($1, $2, 'Weekly', 2500, 'USD', 'weekly', '[]', $3)`, [scheduleId, id, uuidv7()]);
  return { id, scheduleId, home, wf: workflowId(scheduleId, date) };
}

async function student(s: School, withAccount = true, status = 'active', party = uuidv7(NOW), enrolment = uuidv7(NOW)): Promise<Student> {
  n += 1;
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, $4)`, [enrolment, s.id, party, status]);
  let account: string | undefined;
  if (withAccount) {
    const opened = await sim.openAccount({ subjectId: enrolment, homeRef: s.home, owner: { firstName: 'Test', lastName: 'Owner', email: 'owner@example.test', mobile: `+1415559${String(1000 + n)}` } }, `open-${enrolment}`);
    if (!('accountRef' in opened)) throw new Error('no account');
    account = opened.accountRef;
    await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolment, provider: PROVIDER, externalId: account });
  }
  return { party, enrolment, account };
}

const go = (s: School, date = DATE) => run(acts, s.scheduleId, date, uuidv7());
const keyOf = (s: School, st: Student) => transferKey(s.wf, st.party);
const payment = async (s: School, st: Student) => (await db.query<{ status: string; attempts: number; error: string | null; journal_id: string | null }>('select status, attempts, error, journal_id from org.allowance_payment where workflow_id = $1 and member_party_id = $2', [s.wf, st.party])).rows[0];
const runRow = async (s: School) => (await db.query<{ status: string; failures: number; completed_at: string | null }>('select status, failures, completed_at from org.allowance_run where workflow_id = $1', [s.wf])).rows[0]!;
const journals = async () => (await db.query<{ c: string }>('select count(*)::text as c from ledger.journal')).rows[0]!.c;
const completed = async (s: School) => (await db.query(`select 1 from ops.outbox where type = 'allowance.run.completed' and payload->>'workflowId' = $1`, [s.wf])).rowCount;
const casesOf = async (dedupe: string) => (await db.query<{ kind: string; severity: string; payload: Record<string, unknown> }>('select kind, severity, payload from ops.case where dedupe_key = $1', [dedupe])).rows;
const movesFor = (s: School) => sim.moves.filter((m) => m.key.startsWith(s.wf));
const bal = async (acct: string) => (await sim.account(acct)).balance.minor;

describe('payMember on the per-diem rail (TST-INS-029)', () => {
  it('REQ-INS-029 acceptance: two students, one with a per-diem account, USD 25.00: one port move, the other failed, no journal; a rerun calls nobody', async () => {
    const s = await school();
    const a = await student(s);
    const b = await student(s, false);
    const j0 = await journals();
    sim.moves = [];
    const r = await go(s);
    expect(movesFor(s)).toHaveLength(1);
    expect(movesFor(s)[0]!.input).toMatchObject({ fromRef: s.home, toRef: a.account, amount: usd(2_500n) });
    expect(await bal(a.account!)).toBe(2_500n);
    expect(sim.homeBalance(s.home).minor).toBe(7_500n);
    expect(await payment(s, a)).toMatchObject({ status: 'paid', journal_id: null });
    expect(await payment(s, b)).toMatchObject({ status: 'failed', attempts: 1, error: 'no_per_diem_account' });
    expect(await journals()).toBe(j0);
    expect(await runRow(s)).toMatchObject({ status: 'failed', failures: 1 });
    expect(r).toMatchObject({ status: 'failed', paid: 1, failures: 1 });
    expect(r.total.minor).toBe(2_500n);
    const again = await go(s);
    expect(movesFor(s)).toHaveLength(1);
    expect(await journals()).toBe(j0);
    expect(again).toMatchObject({ status: 'failed', paid: 1, failures: 1 });
    expect(again.total.minor).toBe(2_500n);
    expect(await bal(a.account!)).toBe(2_500n);
  });

  it('INSUFFICIENT_FUNDS: failed after ONE attempt; funding the home and rerunning the date makes NO call and stays failed', async () => {
    const s = await school(100n);
    const a = await student(s);
    sim.moves = [];
    await go(s);
    expect(movesFor(s)).toHaveLength(1);
    expect(await payment(s, a)).toMatchObject({ status: 'failed', attempts: 1, error: 'INSUFFICIENT_FUNDS' });
    expect(await runRow(s)).toMatchObject({ status: 'failed' });
    sim.fundHome(s.home, usd(50_000n));
    await go(s);
    expect(movesFor(s)).toHaveLength(1);
    expect(await payment(s, a)).toMatchObject({ status: 'failed', error: 'INSUFFICIENT_FUNDS' });
    expect(await bal(a.account!)).toBe(0n);
  });

  it('a pending answer is recorded pending (never failed): run running, no completed event; a later run settles it with no second move', async () => {
    const s = await school();
    const a = await student(s);
    sim.pendingPayment(keyOf(s, a));
    sim.moves = [];
    const r = await go(s);
    expect(r).toMatchObject({ status: 'running', pending: 1, failures: 0 });
    expect(await payment(s, a)).toMatchObject({ status: 'pending', error: null, journal_id: null });
    expect(await runRow(s)).toMatchObject({ status: 'running', completed_at: null });
    expect(await completed(s)).toBe(0);
    await go(s);
    expect(movesFor(s)).toHaveLength(1);
    expect(await payment(s, a)).toMatchObject({ status: 'paid' });
    expect(await runRow(s)).toMatchObject({ status: 'completed' });
  });

  it('PROVIDER_UNAVAILABLE is recorded pending, not retried to failure; the run stays running with no completed event; the rerun pays', async () => {
    const s = await school();
    const a = await student(s);
    sim.moves = [];
    sim.down = true;
    const r = await go(s);
    sim.down = false;
    expect(r).toMatchObject({ status: 'running', pending: 1, failures: 0 });
    expect(await payment(s, a)).toMatchObject({ status: 'pending', attempts: 1 });
    expect(await runRow(s)).toMatchObject({ status: 'running' });
    expect(await completed(s)).toBe(0);
    await go(s);
    expect(await payment(s, a)).toMatchObject({ status: 'paid' });
    expect(await bal(a.account!)).toBe(2_500n);
  });

  it('a stuck leg (pending past the window, a case open) is recorded pending, run running, no completed event', async () => {
    const s = await school();
    const a = await student(s);
    sim.statusOverride = () => ({ status: 'pending' });
    sim.pendingPayment(keyOf(s, a));
    await go(s);
    clock = new Date(NOW.getTime() + 25 * 3_600_000);
    const r = await go(s);
    clock = NOW;
    sim.statusOverride = undefined;
    expect(r).toMatchObject({ status: 'running', pending: 1, failures: 0 });
    expect(await payment(s, a)).toMatchObject({ status: 'pending' });
    expect(await casesOf(`per-diem-credit:${keyOf(s, a)}`)).toHaveLength(1);
    expect(await runRow(s)).toMatchObject({ status: 'running', completed_at: null });
    expect(await completed(s)).toBe(0);
  });

  it('the flag off mid-run: a leg already at the bank finishes, a student with none is failed per_diem_off, nothing is on the ledger', async () => {
    const s = await school();
    const a = await student(s);
    const b = await student(s);
    // The run started with both and ended after the first: a run that started is not given another member (T-2304).
    const attempt = await acts.startRun(await preview(acts, s.scheduleId, DATE));
    sim.pendingPayment(keyOf(s, a));
    await expect(acts.payMember(s.wf, keyOf(s, a), a.party, usd(2_500n), attempt)).resolves.toEqual({ status: 'pending' });
    clock = new Date(NOW.getTime() + 61 * 60_000);
    const j0 = await journals();
    sim.moves = [];
    flagOn = false;
    try {
      await go(s);
    } finally {
      flagOn = true;
      clock = NOW;
    }
    expect(await payment(s, a)).toMatchObject({ status: 'paid' });
    expect(await payment(s, b)).toMatchObject({ status: 'failed', attempts: 1, error: 'per_diem_off' });
    expect(movesFor(s)).toHaveLength(0);
    expect(await bal(b.account!)).toBe(0n);
    expect(await journals()).toBe(j0);
    expect(await runRow(s)).toMatchObject({ status: 'failed' });
  });

  it('a rail-guard conflict (a ledger-made transfer under the key): failed rail_conflict, no port call, its own case', async () => {
    const s = await school();
    const a = await student(s);
    const key = keyOf(s, a);
    const t = await transfers.create({ idempotencyKey: key, kind: 'allowance', toPartyId: a.party, amount: usd(2_500n), note: 'allowance run' }, NOW);
    await transfers.apply(t.id, 'submit', NOW);
    sim.moves = [];
    await go(s);
    expect(await payment(s, a)).toMatchObject({ status: 'failed', attempts: 1, error: 'rail_conflict' });
    expect(movesFor(s)).toHaveLength(0);
    expect(await casesOf(`allowance-rail:${key}`)).toHaveLength(1);
    expect(await casesOf(paymentConflictKey(key))).toHaveLength(0);
    expect((await db.query<{ state: string }>('select state from ops.transfer where id = $1', [t.id])).rows[0]!.state).toBe('submitted');
  });

  it('an idempotency conflict (the key used for another amount): failed idempotency_conflict, ONE case across reruns, no port call, the transfer untouched', async () => {
    const s = await school();
    const a = await student(s);
    const key = keyOf(s, a);
    const t = await transfers.create({ idempotencyKey: key, kind: 'allowance', toPartyId: a.party, amount: usd(900n), note: 'allowance run' }, NOW);
    sim.moves = [];
    await go(s);
    await go(s);
    expect(await payment(s, a)).toMatchObject({ status: 'failed', attempts: 1, error: 'idempotency_conflict' });
    expect(movesFor(s)).toHaveLength(0);
    const cs = await casesOf(paymentConflictKey(key));
    expect(cs).toHaveLength(1);
    expect(cs[0]).toMatchObject({ kind: PAYMENT_CONFLICT_CASE, severity: 'high', payload: { transferKey: key } });
    expect(await casesOf(`allowance-rail:${key}`)).toHaveLength(0);
    const row = (await db.query<{ state: string; amount_minor: string | number }>('select state, amount_minor from ops.transfer where id = $1', [t.id])).rows[0]!;
    expect(row.state).toBe('created');
    expect(BigInt(row.amount_minor)).toBe(900n);
  });

  it('not_enrolled: a new payment for a party with no enrolment row is failed not_enrolled with no port call', async () => {
    const s = await school();
    const a = await student(s);
    await go(s); // the run has started and the per-diem rail is stored
    const ghost = uuidv7(NOW);
    sim.moves = [];
    await acts.recordRun({ workflowId: s.wf, scheduleId: s.scheduleId, runDate: DATE, memberCount: 1, total: usd(2_500n), members: [{ memberPartyId: ghost }], requiresSecondApproval: false }, 'running');
    await expect(acts.payMember(s.wf, transferKey(s.wf, ghost), ghost, usd(2_500n), 0)).rejects.toMatchObject({ name: 'PaymentRejected', reason: 'not_enrolled' });
    expect(movesFor(s)).toHaveLength(0);
    expect(await payment(s, a)).toMatchObject({ status: 'paid' });
  });

  it('resume first: the enrolment row is gone after the leg was sent: the payment stays pending, never failed', async () => {
    const s = await school();
    const a = await student(s);
    sim.pendingPayment(keyOf(s, a));
    await go(s);
    expect(await payment(s, a)).toMatchObject({ status: 'pending' });
    sim.moves = [];
    await db.query('delete from org.member where id = $1', [a.enrolment]);
    // The preview lists no one now, so the payment is asked for directly, as the workflow would.
    await expect(acts.payMember(s.wf, keyOf(s, a), a.party, usd(2_500n), 0)).resolves.toEqual({ status: 'pending' });
    expect(movesFor(s)).toHaveLength(0);
    expect(await payment(s, a)).toMatchObject({ status: 'pending', error: null });
  });

  it('resume first: the student re-enrolled during a pending leg: the stored enrolment finishes it, paid, one move', async () => {
    const s = await school();
    const a = await student(s);
    sim.pendingPayment(keyOf(s, a));
    await go(s);
    sim.moves = [];
    await db.query(`update org.member set status = 'removed' where id = $1`, [a.enrolment]);
    await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [uuidv7(NOW), s.id, a.party]);
    await go(s);
    expect(await payment(s, a)).toMatchObject({ status: 'paid', error: null });
    expect(movesFor(s)).toHaveLength(0);
    expect(await bal(a.account!)).toBe(2_500n);
    expect(await runRow(s)).toMatchObject({ status: 'completed' });
  });

  it('a stored per_diem rail with no rail options is a plain error (retried), not a final per_diem_off', async () => {
    const s = await school();
    const a = await student(s);
    await go(s);
    const bare = new PostgresAllowanceActivities(db, new PostgresLedger(db), new AccountService(db, new PostgresLedger(db)), new ApprovalService(db), transfers, new InstitutionCredit(db, new ApprovalService(db), new AuditService(db), new KybGate(new InstitutionKyb(db, new ApprovalService(db), new AuditService(db)))), () => clock);
    const err = await bare.payMember(s.wf, keyOf(s, a), a.party, usd(2_500n)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).name).not.toBe('PaymentRejected');
  });
});

describe('who a per-diem run pays (T-2304, TST-INS-029, REQ-INS-029)', () => {
  /** The run as the API runs it: a started date keeps its members. */
  const ask = (s: School) => run(acts.forRun(s.scheduleId, DATE), s.scheduleId, DATE, uuidv7());
  const parties = (xs: readonly { memberPartyId: string }[]) => xs.map((x) => x.memberPartyId).sort();

  it('an active member and a verified one with an account are paid; a verified one without, an invited and a removed one are not in the run; the total equals the rows; a rerun pays nobody twice', async () => {
    const s = await school();
    const active = await student(s);
    const verified = await student(s, true, 'verified');
    const others = [await student(s, false, 'verified'), await student(s, true, 'invited'), await student(s, true, 'removed'), await student(s, true, 'declined')];
    sim.moves = [];
    const p = await preview(acts.forRun(s.scheduleId, DATE), s.scheduleId, DATE);
    expect(parties(p.members)).toEqual([active.party, verified.party].sort());
    expect(p).toMatchObject({ memberCount: 2, total: usd(5_000n) });
    expect(await ask(s)).toMatchObject({ status: 'completed', paid: 2, failures: 0, total: usd(5_000n) });
    expect(await ask(s)).toMatchObject({ status: 'completed', paid: 2, failures: 0, total: usd(5_000n) });
    expect(movesFor(s)).toHaveLength(2);
    for (const st of [active, verified]) {
      expect(await payment(s, st)).toMatchObject({ status: 'paid' });
      expect(await bal(st.account!)).toBe(2_500n);
    }
    for (const st of others) expect(await payment(s, st)).toBeUndefined();
    expect(sim.homeBalance(s.home).minor).toBe(5_000n);
  });

  it('an active member with no account stays in the run and is failed, as before', async () => {
    const s = await school();
    const a = await student(s, false);
    expect(await ask(s)).toMatchObject({ status: 'failed', paid: 0, failures: 1 });
    expect(await payment(s, a)).toMatchObject({ status: 'failed', error: 'no_per_diem_account' });
  });

  it('a member verified at two institutions is paid by the one that runs, to the account held there', async () => {
    const [s, other] = [await school(), await school()];
    const here = await student(s, true, 'verified');
    const there = await student(other, true, 'verified', here.party);
    await ask(s);
    expect(await bal(here.account!)).toBe(2_500n);
    expect(await bal(there.account!)).toBe(0n);
    expect(sim.homeBalance(other.home).minor).toBe(10_000n);
  });

  it('an account at another institution, or of another provider, does not put a verified member in the run', async () => {
    const [s, other] = [await school(), await school()];
    const here = await student(s, false, 'verified');
    await student(other, true, 'verified', here.party);
    await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: here.enrolment, provider: 'another', externalId: `x-${here.enrolment}` });
    expect((await preview(acts, s.scheduleId, DATE)).members).toEqual([]);
  });

  it('two enrolments of one person at the institution are one payment, to the one that holds the account', async () => {
    const s = await school();
    // The one with no account has the lower id, so the id alone would choose it.
    const [low, high] = [uuidv7(NOW), uuidv7(NOW)].sort() as [string, string];
    const bare = await student(s, false, 'active', undefined, low);
    const held = await student(s, true, 'verified', bare.party, high);
    expect(await ask(s)).toMatchObject({ status: 'completed', paid: 1, total: usd(2_500n) });
    expect(await bal(held.account!)).toBe(2_500n);
  });

  it('a run that started keeps its members: one who becomes payable during it is not added, by the worker or by a second request; the next date pays them', async () => {
    const s = await school();
    const a = await student(s);
    sim.pendingPayment(keyOf(s, a));
    expect(await ask(s)).toMatchObject({ status: 'running', pending: 1 });
    const late = await student(s, true, 'verified');
    sim.moves = [];
    expect((await preview(acts.forRun(s.scheduleId, DATE), s.scheduleId, DATE)).members).toEqual([{ memberPartyId: a.party }]);
    await resume();
    expect(await payment(s, a)).toMatchObject({ status: 'paid' });
    expect(await ask(s)).toMatchObject({ status: 'completed', paid: 1, total: usd(2_500n) });
    expect(await payment(s, late)).toBeUndefined();
    expect(movesFor(s)).toHaveLength(0);
    expect(parties((await preview(acts.forRun(s.scheduleId, '2026-12-17'), s.scheduleId, '2026-12-17')).members)).toEqual([a.party, late.party].sort());
  });

  it('a started run keeps a member it had not reached: the takeover pays them, with the flag of the listing off or on', async () => {
    const s = await school();
    const v = await student(s, true, 'verified');
    await acts.startRun(await preview(acts.forRun(s.scheduleId, DATE), s.scheduleId, DATE));
    flagOn = false;
    try {
      expect((await preview(acts.forRun(s.scheduleId, DATE), s.scheduleId, DATE)).members).toEqual([{ memberPartyId: v.party }]);
    } finally {
      flagOn = true;
    }
    clock = new Date(NOW.getTime() + 61 * 60_000);
    try {
      expect(await ask(s)).toMatchObject({ status: 'completed', paid: 1 });
    } finally {
      clock = NOW;
    }
    expect(await bal(v.account!)).toBe(2_500n);
  });

  it('a start whose list was read before the run started, and names someone else, is refused and writes nothing', async () => {
    const s = await school();
    const a = await student(s);
    const p = await preview(acts, s.scheduleId, DATE);
    await ask(s);
    const late = await student(s, true, 'verified');
    const wider = { ...p, members: [...p.members, { memberPartyId: late.party }], memberCount: 2, total: usd(5_000n) };
    await expect(acts.startRun(wider)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await acts.latestAttempt(s.wf)).toBe(0);
    expect(await payment(s, a)).toMatchObject({ status: 'paid' });
    expect(await payment(s, late)).toBeUndefined();
  });
});

describe('a per-diem start lists its members again under its locks (T-2304, TST-INS-029, REQ-INS-029)', () => {
  const ask = (s: School) => run(acts.forRun(s.scheduleId, DATE), s.scheduleId, DATE, uuidv7());
  const listed = async (s: School) => (await preview(acts.forRun(s.scheduleId, DATE), s.scheduleId, DATE)).members.map((m) => m.memberPartyId);
  const stored = async (s: School) => (await db.query<{ value: string }>('select value from ops.workflow_marker where kind = $1 and subject_id = $2', [MEMBERS_KIND(DATE), s.scheduleId])).rows.map((r) => JSON.parse(r.value) as string[]);
  const fullRow = async (s: School) => (await db.query('select * from org.allowance_run where workflow_id = $1', [s.wf])).rows[0];
  /** The run as one that started before its members were stored: every other record of it stays. */
  const forgetMembers = async (s: School) => {
    await db.query('alter table ops.workflow_marker disable trigger user');
    await db.query('delete from ops.workflow_marker where kind = $1 and subject_id = $2', [MEMBERS_KIND(DATE), s.scheduleId]);
    await db.query('alter table ops.workflow_marker enable trigger user');
    expect(await stored(s)).toEqual([]);
  };
  const later = async <T,>(fn: () => Promise<T>): Promise<T> => {
    clock = new Date(NOW.getTime() + 61 * 60_000);
    try {
      return await fn();
    } finally {
      clock = NOW;
    }
  };

  it('a closed date with no stored members: asked again, verified members with an account are not in it and nobody new is paid', async () => {
    const s = await school();
    const a = await student(s);
    await ask(s);
    await forgetMembers(s);
    const v = await student(s, true, 'verified');
    sim.moves = [];
    expect(await listed(s)).toEqual([a.party]);
    expect(await ask(s)).toMatchObject({ status: 'completed', paid: 1, total: usd(2_500n) });
    expect(await stored(s)).toEqual([[a.party]]);
    expect(await ask(s)).toMatchObject({ status: 'completed', paid: 1 });
    expect(movesFor(s)).toHaveLength(0);
    expect(await payment(s, v)).toBeUndefined();
    expect(await bal(v.account!)).toBe(0n);
  });

  it('a date that started and stopped part way with no stored members: the takeover pays the active member it had not reached, and no verified one', async () => {
    const s = await school();
    const [a, b] = [await student(s), await student(s)];
    const attempt = await acts.startRun(await preview(acts, s.scheduleId, DATE));
    await acts.payMember(s.wf, keyOf(s, a), a.party, usd(2_500n), attempt);
    await forgetMembers(s);
    const v = await student(s, true, 'verified');
    expect(await later(() => ask(s))).toMatchObject({ status: 'completed', paid: 2, total: usd(5_000n) });
    expect((await stored(s))[0]!.sort()).toEqual([a.party, b.party].sort());
    expect(await bal(b.account!)).toBe(2_500n);
    expect(await payment(s, v)).toBeUndefined();
    expect(await bal(v.account!)).toBe(0n);
  });

  it('a verified member who already has a payment in such a date stays in it, by a payment row or by a transfer alone', async () => {
    const s = await school();
    const [row, leg] = [await student(s), await student(s)];
    const attempt = await acts.startRun(await preview(acts, s.scheduleId, DATE));
    await acts.recordPayment(s.wf, row.party, keyOf(s, row), 'failed', 1, undefined, 'per_diem_off', attempt);
    sim.pendingPayment(keyOf(s, leg));
    await acts.payMember(s.wf, keyOf(s, leg), leg.party, usd(2_500n), attempt);
    await forgetMembers(s);
    await db.query(`update org.member set status = 'verified' where institution_id = $1`, [s.id]);
    await student(s, true, 'verified');
    expect((await listed(s)).sort()).toEqual([row.party, leg.party].sort());
  });

  it('a wider list is refused for a date with no stored members, and is not stored', async () => {
    const s = await school();
    const a = await student(s);
    await ask(s);
    await forgetMembers(s);
    const v = await student(s, true, 'verified');
    const wide = await preview(acts, s.scheduleId, DATE);
    expect(wide.members).toHaveLength(2);
    await expect(acts.startRun(wide)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await stored(s)).toEqual([]);
    expect(await acts.latestAttempt(s.wf)).toBe(0);
    expect(await payment(s, a)).toMatchObject({ status: 'paid' });
    expect(await payment(s, v)).toBeUndefined();
  });

  it('a list made for the ledger rail does not start on the per-diem rail: 409 and nothing stored; the next request pays everyone', async () => {
    const s = await school();
    const a = await student(s);
    const v = await student(s, true, 'verified');
    flagOn = false;
    let p: Preview;
    try {
      p = await preview(acts.forRun(s.scheduleId, DATE), s.scheduleId, DATE);
    } finally {
      flagOn = true;
    }
    expect(p.members).toEqual([{ memberPartyId: a.party }]);
    await expect(acts.startRun(p)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await stored(s)).toEqual([]);
    expect(await acts.railOf(s.wf)).toBeUndefined();
    expect(await acts.latestAttempt(s.wf)).toBeUndefined();
    expect(await runRow(s)).toMatchObject({ status: 'preview' });
    expect(await ask(s)).toMatchObject({ status: 'completed', paid: 2 });
    expect(await bal(v.account!)).toBe(2_500n);
  });

  it('a narrower list than the stored one is refused: the run row and the unpaid member stay as they were, and the takeover pays them', async () => {
    const s = await school();
    const [a, b] = [await student(s), await student(s, true, 'verified')];
    const p = await preview(acts, s.scheduleId, DATE);
    const narrow = { ...p, members: [{ memberPartyId: a.party }], memberCount: 1, total: usd(2_500n) };
    await acts.startRun(p);
    const before = await fullRow(s);
    await later(async () => {
      await expect(acts.startRun(narrow)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      expect(await fullRow(s)).toEqual(before);
      expect(await acts.latestAttempt(s.wf)).toBe(0);
      expect(await ask(s)).toMatchObject({ status: 'completed', paid: 2 });
    });
    expect(await bal(b.account!)).toBe(2_500n);
  });
});

describe('a stop and the per-diem rail (T-2112, TST-INS-029, REQ-INS-029)', () => {
  const amount = usd(2_500n);
  const active = async (s: School) => (await db.query<{ active: boolean }>('select active from org.allowance_schedule where id = $1', [s.scheduleId])).rows[0]!.active;
  const leg = async (key: string) => (await db.query<{ state: string; failure_code: string | null }>('select state, failure_code from ops.transfer where idempotency_key = $1', [key])).rows[0];
  const inProgress = '409 run_in_progress';

  /** A per-diem payment at the bank and pending, with no payment row, on a run that another attempt's end closed. */
  async function openLeg(s: School, st: Student): Promise<void> {
    const p = await preview(acts, s.scheduleId, DATE);
    const attempt = await acts.startRun(p);
    sim.pendingPayment(keyOf(s, st));
    await expect(acts.payMember(s.wf, keyOf(s, st), st.party, amount, attempt)).resolves.toEqual({ status: 'pending' });
    await db.query(`update org.allowance_run set status = 'failed', completed_at = $2 where workflow_id = $1`, [s.wf, NOW]);
  }

  it('a payment open at the bank with no row holds the stop; once the bank settles it the stop goes through and nothing moves afterwards', async () => {
    const s = await school();
    const a = await student(s);
    await openLeg(s, a);
    expect(await payment(s, a)).toBeUndefined();
    expect(await stop(s)).toBe(inProgress);
    expect(await active(s)).toBe(true);
    await expect(acts.payMember(s.wf, keyOf(s, a), a.party, amount, 0)).resolves.toEqual({ status: 'paid' });
    expect(await stop(s)).toBe('stopped');
    sim.moves = [];
    await resume();
    await expect(acts.payMember(s.wf, keyOf(s, a), a.party, amount, 0)).resolves.toEqual({ status: 'paid' });
    expect(movesFor(s)).toHaveLength(0);
    expect(await bal(a.account!)).toBe(2_500n);
  });

  it('a pending row on a closed run holds the stop; once the bank refuses the payment the stop goes through and nothing moves afterwards', async () => {
    const s = await school();
    const a = await student(s);
    sim.pendingPayment(keyOf(s, a));
    await go(s);
    await db.query(`update org.allowance_run set status = 'failed', completed_at = $2 where workflow_id = $1`, [s.wf, NOW]);
    expect(await payment(s, a)).toMatchObject({ status: 'pending' });
    expect(await stop(s)).toBe(inProgress);
    sim.statusOverride = () => ({ status: 'rejected', reason: 'INSUFFICIENT_FUNDS' });
    try {
      await resume();
    } finally {
      sim.statusOverride = undefined;
    }
    expect(await payment(s, a)).toMatchObject({ status: 'failed' });
    const before = await bal(a.account!);
    expect(await stop(s)).toBe('stopped');
    sim.moves = [];
    await resume();
    expect(movesFor(s)).toHaveLength(0);
    expect(await bal(a.account!)).toBe(before);
    expect(await leg(keyOf(s, a))).toMatchObject({ state: 'failed' });
  });

  it('a payment of a stopped schedule never starts at the bank: refused, its transfer failed, no move', async () => {
    const s = await school();
    const a = await student(s);
    const p = await preview(acts, s.scheduleId, DATE);
    await acts.startRun(p);
    await db.query(`update org.allowance_run set status = 'failed' where workflow_id = $1`, [s.wf]);
    expect(await stop(s)).toBe('stopped');
    sim.moves = [];
    const pay = () => acts.payMember(s.wf, keyOf(s, a), a.party, amount, 0);
    for (let i = 0; i < 2; i += 1) await expect(pay()).rejects.toMatchObject({ name: 'PaymentRejected', reason: 'schedule_stopped' });
    expect(await leg(keyOf(s, a))).toEqual({ state: 'failed', failure_code: 'SCHEDULE_STOPPED' });
    expect(movesFor(s)).toHaveLength(0);
    expect(await bal(a.account!)).toBe(0n);
    await acts.recordPayment(s.wf, a.party, keyOf(s, a), 'failed', 1, undefined, 'schedule_stopped', 0);
    expect(await payment(s, a)).toMatchObject({ status: 'failed', error: 'SCHEDULE_STOPPED' });
  });

  it('a transfer key or a member that belongs to another payment is a conflict and writes nothing', async () => {
    const s = await school();
    const [a, b] = [await student(s), await student(s)];
    const p = await preview(acts, s.scheduleId, DATE);
    const attempt = await acts.startRun(p);
    const record = (st: Student, key: string) => acts.recordPayment(s.wf, st.party, key, 'paid', 1, undefined, undefined, attempt);
    await acts.recordPayment(s.wf, a.party, keyOf(s, a), 'failed', 1, undefined, 'first', attempt);
    const before = (await db.query('select * from org.allowance_payment where workflow_id = $1', [s.wf])).rows;
    await expect(record(b, keyOf(s, a))).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    await expect(record(a, keyOf(s, b))).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect((await db.query('select * from org.allowance_payment where workflow_id = $1', [s.wf])).rows).toEqual(before);
  });

  /** A run another attempt's end closed, with the student's leg left `created`: the attempt ended between the create and the submit. */
  async function createdLeg(s: School, st: Student): Promise<void> {
    const p = await preview(acts, s.scheduleId, DATE);
    const attempt = await acts.startRun(p);
    const spy = vi.spyOn(transfers, 'apply').mockRejectedValueOnce(new Error('the process ended'));
    try {
      await expect(acts.payMember(s.wf, keyOf(s, st), st.party, amount, attempt)).rejects.toThrow('the process ended');
    } finally {
      spy.mockRestore();
    }
    await db.query(`update org.allowance_run set status = 'failed', completed_at = $2 where workflow_id = $1`, [s.wf, NOW]);
    expect(await leg(keyOf(s, st))).toEqual({ state: 'created', failure_code: null });
  }
  const close = (party: string) =>
    db.query(`insert into identity.user_account (party_id, phone_index, phone_sealed, status, created_at) values ($1, $2, $2, 'closed', $3)`, [party, Buffer.from(party.replaceAll('-', ''), 'hex'), NOW]);
  const ended = { state: 'failed', failure_code: 'SCHEDULE_STOPPED' };

  it('a leg left `created` by a closed member does not block the stop: it ends failed, and a later submit or resume pass asks the bank for nothing', async () => {
    const s = await school();
    const a = await student(s);
    sim.moves = [];
    await createdLeg(s, a);
    await close(a.party);
    await acts.recordPayment(s.wf, a.party, keyOf(s, a), 'failed', 1, undefined, 'the process ended', 0);
    expect(await payment(s, a)).toMatchObject({ status: 'pending' });
    expect(await stop(s)).toBe('stopped');
    expect(await leg(keyOf(s, a))).toEqual(ended);
    expect(await payment(s, a)).toMatchObject({ status: 'failed' });
    await expect(acts.payMember(s.wf, keyOf(s, a), a.party, amount, 0)).rejects.toMatchObject({ reason: 'schedule_stopped' });
    await resume();
    expect(movesFor(s)).toHaveLength(0);
    expect(await bal(a.account!)).toBe(0n);
  });

  it('a submit that arrives after the stop finds its leg failed: refused, and the bank is asked for nothing', async () => {
    const s = await school();
    const a = await student(s);
    await createdLeg(s, a);
    sim.moves = [];
    const real = transfers.apply.bind(transfers);
    let answer = '';
    const spy = vi.spyOn(transfers, 'apply').mockImplementationOnce(async (...args) => {
      expect(args[1]).toBe('submit');
      answer = await stop(s);
      return real(...args);
    });
    try {
      await expect(acts.payMember(s.wf, keyOf(s, a), a.party, amount, 0)).rejects.toMatchObject({ reason: 'schedule_stopped' });
    } finally {
      spy.mockRestore();
    }
    expect(answer).toBe('stopped');
    expect(await leg(keyOf(s, a))).toEqual(ended);
    expect(movesFor(s)).toHaveLength(0);
  });

  it('a submit that was first holds the stop, and a `created` leg beside it stays as it was', async () => {
    const s = await school();
    const [a, b] = [await student(s), await student(s)];
    await createdLeg(s, a);
    sim.pendingPayment(keyOf(s, b));
    await expect(acts.payMember(s.wf, keyOf(s, b), b.party, amount, 0)).resolves.toEqual({ status: 'pending' });
    expect(await stop(s)).toBe(inProgress);
    expect(await active(s)).toBe(true);
    expect(await leg(keyOf(s, a))).toEqual({ state: 'created', failure_code: null });
    expect(await leg(keyOf(s, b))).toEqual({ state: 'submitted', failure_code: null });
  });

  it('a leg held by staff has started and not ended: it holds the stop', async () => {
    const s = await school();
    const a = await student(s);
    await openLeg(s, a);
    const id = (await transfers.byKey(keyOf(s, a)))!.id;
    await transfers.apply(id, 'hold', NOW);
    expect(await stop(s)).toBe(inProgress);
    expect(await leg(keyOf(s, a))).toMatchObject({ state: 'pending_hold' });
  });

  it('a closed member listed in a later run of the date: the leg ends failed, the run ends, the stop goes through and the bank is never asked', async () => {
    const s = await school();
    const a = await student(s);
    sim.moves = [];
    // Every try of the first run ends between the create and the submit: the leg stays `created` and the run waits on it.
    const spy = vi.spyOn(transfers, 'apply').mockRejectedValue(new Error('the process ended'));
    try {
      expect(await go(s)).toMatchObject({ status: 'running', pending: 1 });
    } finally {
      spy.mockRestore();
    }
    expect(await leg(keyOf(s, a))).toEqual({ state: 'created', failure_code: null });
    await close(a.party);
    expect(await go(s)).toMatchObject({ status: 'failed', pending: 0, failures: 1 });
    expect(await leg(keyOf(s, a))).toEqual({ state: 'failed', failure_code: 'MEMBER_CLOSED' });
    expect(await payment(s, a)).toMatchObject({ status: 'failed', error: 'MEMBER_CLOSED' });
    expect(await runRow(s)).toMatchObject({ status: 'failed' });
    expect(await stop(s)).toBe('stopped');
    await resume();
    expect(movesFor(s)).toHaveLength(0);
    expect(await bal(a.account!)).toBe(0n);
  });

  it.each(['MEMBER_CLOSED', 'home_changed'] as const)('%s (T-2118): a leg left `created` holds the stop until the resume pass ends it; a rerun of the date answers that reason and the bank is never asked', async (cause) => {
    const s = await school();
    const a = await student(s);
    sim.moves = [];
    const spy = vi.spyOn(transfers, 'apply').mockRejectedValue(new Error('the process ended'));
    try {
      expect(await go(s)).toMatchObject({ status: 'running', pending: 1 });
    } finally {
      spy.mockRestore();
    }
    expect(await leg(keyOf(s, a))).toEqual({ state: 'created', failure_code: null });
    if (cause === 'MEMBER_CLOSED') await close(a.party);
    else movedHomes.set(s.id, 'h:another-home');
    expect(await stop(s)).toBe(inProgress);
    await resume();
    expect(await leg(keyOf(s, a))).toEqual({ state: 'failed', failure_code: cause });
    expect(await payment(s, a)).toMatchObject({ status: 'failed', error: cause });
    expect(await runRow(s)).toMatchObject({ status: 'failed', failures: 1 });
    expect(await go(s)).toMatchObject({ status: 'failed', paid: 0, pending: 0, failures: 1 });
    await expect(acts.payMember(s.wf, keyOf(s, a), a.party, amount, 1)).rejects.toMatchObject({ name: 'PaymentRejected', reason: cause });
    expect(await payment(s, a)).toMatchObject({ status: 'failed', error: cause });
    expect(await stop(s)).toBe('stopped');
    expect(movesFor(s)).toHaveLength(0);
    expect(await bal(a.account!)).toBe(0n);
  });

  it('a closed member with no leg is refused with no transfer made', async () => {
    const s = await school();
    const a = await student(s);
    await close(a.party);
    expect(await go(s)).toMatchObject({ status: 'failed', failures: 1 });
    expect(await payment(s, a)).toMatchObject({ status: 'failed', attempts: 1, error: 'MEMBER_CLOSED' });
    expect(await leg(keyOf(s, a))).toBeUndefined();
  });

  it('a leg submitted by the time the closed answer is acted on stays as it is', async () => {
    const s = await school();
    const a = await student(s);
    await createdLeg(s, a);
    await close(a.party);
    const real = transfers.apply.bind(transfers);
    const spy = vi.spyOn(transfers, 'apply').mockImplementationOnce(async (id, event, at, extra) => {
      expect(event).toBe('fail');
      await real(id, 'submit', at);
      return real(id, event, at, extra);
    });
    try {
      await expect(acts.payMember(s.wf, keyOf(s, a), a.party, amount, 0)).rejects.toMatchObject({ reason: 'MEMBER_CLOSED' });
    } finally {
      spy.mockRestore();
    }
    expect(await leg(keyOf(s, a))).toEqual({ state: 'submitted', failure_code: null });
  });
});
