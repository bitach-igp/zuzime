// TST-INS-003, TST-INS-029 (T-2321): a schedule with the cadence `once` pays on one date. Over PGlite, the MemberAccountSimulator and the real
// activities, on both rails: a start for another date is refused once a run of the schedule has paid or is in flight, a run that paid nothing leaves
// the schedule free, the same date replays, and an attempt that outlives its run pays nothing once another date has started. Money asserts compare bigint.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { MemberAccountSimulator } from '@zuz/ports';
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
import { creditNote } from '../../wallet/per-diem-credit.ts';
import { InstitutionCredit } from '../credit.ts';
import { KybGate } from '../kyb-gate.ts';
import { InstitutionKyb } from '../kyb.ts';
import { PostgresAllowanceActivities, ALLOWANCE_ATTEMPT_STALE_MS } from './activities.ts';
import { resumePendingAllowances } from './resume.ts';
import { preview, run, transferKey, workflowId } from './workflow.ts';

const [ONE, TWO, THREE] = ['2026-12-10', '2026-12-11', '2026-12-12'] as const;
const PROVIDER = 'simulator';
const REFUSED = { code: 'IDEMPOTENCY_CONFLICT', extra: { reason: 'schedule_already_ran' } };
type Rail = 'ledger' | 'per_diem';

let db: TestDatabase;
let ledger: PostgresLedger;
let accounts: AccountService;
let transfers: TransferService;
let bank: MemberAccountSimulator;
let clock = new Date('2026-12-10T08:00:00Z');
let n = 0;
let activitiesFor: (home: string | undefined) => PostgresAllowanceActivities;
let resumeDeps: (home: string, acts: PostgresAllowanceActivities) => Parameters<typeof resumePendingAllowances>[0];

beforeAll(async () => {
  db = await createTestDatabase();
  const approvals = new ApprovalService(db);
  const audit = new AuditService(db);
  const kyb = new KybGate(new InstitutionKyb(db, approvals, audit));
  ledger = new PostgresLedger(db);
  accounts = new AccountService(db, ledger);
  transfers = new TransferService(db);
  bank = new MemberAccountSimulator();
  const flags = new StaticFlags(undefined, { 'wallet.perDiem': true, 'institutions.money': true });
  const credit = new InstitutionCredit(db, approvals, audit, kyb);
  activitiesFor = (home) => new PostgresAllowanceActivities(db, ledger, accounts, approvals, transfers, credit, () => clock, { flags, port: bank, provider: PROVIDER, kyb, homeOf: async () => home });
  resumeDeps = (home, payments) => ({ db, flags, transfers, port: bank, provider: PROVIDER, homeOf: async () => home, payments });
}, 60_000);
afterAll(async () => db.close());

/** An institution on `rail` with a schedule of `amount` for `count` students. On the ledger rail it holds `holds`; on the other each student has an account and the home holds it. */
async function setUp(rail: Rail, o: { cadence?: 'once' | 'weekly'; count?: number; holds?: bigint } = {}) {
  n += 1;
  const { cadence = 'once', count = 1, holds = 100_000n } = o;
  const currency = rail === 'per_diem' ? ('USD' as const) : ('ILS' as const);
  const amount = money(2_500n, currency);
  const [institutionId, scheduleId] = [uuidv7(), uuidv7()];
  const home = rail === 'per_diem' ? `h:t2321-${n}` : undefined;
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [institutionId]);
  await decideKyb(db, institutionId);
  await db.query(`insert into org.allowance_schedule (id, institution_id, name, amount_minor, currency, cadence, member_filter, created_by) values ($1, $2, 'One', $3, $4, $5, '[]', $6)`, [scheduleId, institutionId, amount.minor.toString(), currency, cadence, uuidv7()]);
  const fund = async (minor: bigint) => {
    if (home) bank.fundHome(home, money(minor, 'USD'));
    else await ledger.post({ idempotencyKey: `t2321-fund-${uuidv7()}`, kind: 'deposit', postings: [{ accountId: await accounts.systemAccount('partner_settlement', 'ILS'), currency: 'ILS', amountMinor: minor }, { accountId: await accounts.institutionAccount(institutionId, 'ILS'), currency: 'ILS', amountMinor: -minor }] });
  };
  if (holds > 0n) await fund(holds);
  const parties: string[] = [];
  const refs = new Map<string, string>();
  const enrolments = new Map<string, string>();
  for (let i = 0; i < count; i += 1) {
    n += 1;
    const [party, enrolment] = [uuidv7(), uuidv7()];
    parties.push(party);
    enrolments.set(party, enrolment);
    if (!home) await accounts.provisionMember(party);
    await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Student', $3, 'active')`, [enrolment, institutionId, party]);
    if (home) {
      const opened = await bank.openAccount({ subjectId: enrolment, homeRef: home, owner: { firstName: 'Test', lastName: 'Owner', email: 'owner@example.test', mobile: `+1415558${String(1000 + n)}` } }, `open-${enrolment}`);
      if (!('accountRef' in opened)) throw new Error('no account');
      refs.set(party, opened.accountRef);
      await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolment, provider: PROVIDER, externalId: opened.accountRef });
    }
  }
  const acts = activitiesFor(home);
  const requester = uuidv7();
  const runOn = (date: string) => run(acts.forRun(scheduleId, date), scheduleId, date, requester);
  /** The run of `date` as started, with nobody paid yet. */
  const startOn = async (date: string) => {
    const p = await preview(acts.forRun(scheduleId, date), scheduleId, date);
    return { p, attempt: await acts.startRun(p) };
  };
  const payOn = (date: string, party: string, attempt: number) => acts.payMember(workflowId(scheduleId, date), transferKey(workflowId(scheduleId, date), party), party, amount, attempt);
  /** What the students have been paid, all dates together. */
  const held = async () => {
    let sum = 0n;
    for (const p of parties) sum += home ? (await bank.account(refs.get(p)!)).balance.minor : (await accounts.purses(p)).find((x) => x.currency === 'ILS')!.available.minor;
    return sum;
  };
  const statusOf = async (date: string) => (await db.query<{ status: string }>('select status from org.allowance_run where schedule_id = $1 and run_date = $2', [scheduleId, date])).rows[0]?.status;
  const starts = async (date: string) => (await db.query('select 1 from ops.workflow_marker where kind = $1 and subject_id = $2', [`allowance_started:${date}`, scheduleId])).rowCount;
  return { institutionId, scheduleId, home, parties, enrolments, acts, amount, fund, runOn, startOn, payOn, held, statusOf, starts };
}

describe.each<Rail>(['ledger', 'per_diem'])('a `once` schedule pays on one date, on the %s rail (T-2321)', (rail) => {
  it('after a paid run a start for another date, later or earlier, is refused and pays nobody; the same date replays with nothing more paid', async () => {
    const s = await setUp(rail, { count: 2 });
    expect(await s.runOn(TWO)).toMatchObject({ status: 'completed', paid: 2 });
    for (const date of [THREE, ONE]) {
      await expect(s.runOn(date)).rejects.toMatchObject(REFUSED);
      expect(await s.starts(date)).toBe(0);
      expect(await s.statusOf(date)).toBe('preview');
    }
    expect(await s.runOn(TWO)).toMatchObject({ status: 'completed', paid: 2, failures: 0 });
    expect(await s.held()).toBe(5_000n);
  });

  it('while a run is in flight with nobody paid yet, another date is refused', async () => {
    const s = await setUp(rail);
    await s.startOn(ONE);
    await expect(s.startOn(TWO)).rejects.toMatchObject(REFUSED);
    expect(await s.starts(TWO)).toBe(0);
  });

  it('a weekly schedule runs on each date, as before', async () => {
    const s = await setUp(rail, { cadence: 'weekly' });
    for (const date of [ONE, TWO]) expect(await s.runOn(date)).toMatchObject({ status: 'completed', paid: 1 });
    expect(await s.held()).toBe(5_000n);
  });

  it('a run that ended with nobody paid leaves the schedule free: another date pays, once, and the first date is then refused', async () => {
    const s = await setUp(rail);
    const { p } = await s.startOn(ONE);
    const wf = workflowId(s.scheduleId, ONE);
    await db.query(`insert into org.allowance_payment (workflow_id, member_party_id, transfer_key, status) values ($1, $2, $3, 'failed')`, [wf, s.parties[0]!, transferKey(wf, s.parties[0]!)]);
    await db.query(`update org.allowance_run set status = 'failed', failures = 1 where workflow_id = $1`, [p.workflowId]);
    expect(await s.runOn(TWO)).toMatchObject({ status: 'completed', paid: 1 });
    await expect(s.startOn(ONE)).rejects.toMatchObject(REFUSED);
    await expect(s.startOn(THREE)).rejects.toMatchObject(REFUSED);
    expect(await s.held()).toBe(2_500n);
  });

  it('a run that paid one of two holds the schedule to its date', async () => {
    const s = await setUp(rail, { count: 2 });
    const { attempt } = await s.startOn(ONE);
    const [wf, party] = [workflowId(s.scheduleId, ONE), s.parties[0]!];
    const answer = await s.payOn(ONE, party, attempt);
    expect(answer.status).toBe('paid');
    await s.acts.recordPayment(wf, party, transferKey(wf, party), 'paid', 1, undefined, undefined, attempt);
    await db.query(`update org.allowance_run set status = 'failed', failures = 1 where workflow_id = $1`, [wf]);
    await expect(s.startOn(TWO)).rejects.toMatchObject(REFUSED);
  });

  it('a payment that landed with no row yet holds the schedule to its date', async () => {
    const s = await setUp(rail);
    const { attempt } = await s.startOn(ONE);
    expect((await s.payOn(ONE, s.parties[0]!, attempt)).status).toBe('paid');
    await db.query(`update org.allowance_run set status = 'failed' where workflow_id = $1`, [workflowId(s.scheduleId, ONE)]);
    expect((await db.query('select 1 from org.allowance_payment where workflow_id = $1', [workflowId(s.scheduleId, ONE)])).rowCount).toBe(0);
    await expect(s.startOn(TWO)).rejects.toMatchObject(REFUSED);
  });

  it.each(['paid', 'pending'] as const)('a %s row of an ended run holds the schedule to its date by itself', async (status) => {
    const s = await setUp(rail);
    const { p } = await s.startOn(ONE);
    await db.query(`insert into org.allowance_payment (workflow_id, member_party_id, transfer_key, status) values ($1, $2, $3, $4)`, [p.workflowId, s.parties[0]!, transferKey(p.workflowId, s.parties[0]!), status]);
    await db.query(`update org.allowance_run set status = 'failed' where workflow_id = $1`, [p.workflowId]);
    await expect(s.startOn(TWO)).rejects.toMatchObject(REFUSED);
  });

  it('a row that an ended run writes late does not stop the payments of the run that started after it', async () => {
    const s = await setUp(rail);
    const { p } = await s.startOn(ONE);
    await db.query(`update org.allowance_run set status = 'failed' where workflow_id = $1`, [p.workflowId]);
    const next = await s.startOn(TWO);
    await db.query(`insert into org.allowance_payment (workflow_id, member_party_id, transfer_key, status) values ($1, $2, $3, 'pending')`, [p.workflowId, s.parties[0]!, transferKey(p.workflowId, s.parties[0]!)]);
    expect((await s.payOn(TWO, s.parties[0]!, next.attempt)).status).toBe('paid');
  });

  it('an attempt that outlives its run pays nothing once another date has started, and that date pays', async () => {
    const s = await setUp(rail);
    const old = await s.startOn(ONE);
    await db.query(`update org.allowance_run set status = 'failed', failures = 1 where workflow_id = $1`, [old.p.workflowId]);
    const next = await s.startOn(TWO);
    await expect(s.payOn(ONE, s.parties[0]!, old.attempt)).rejects.toMatchObject({ name: 'PaymentRejected', reason: 'run_stopped' });
    expect((await transfers.byKey(transferKey(old.p.workflowId, s.parties[0]!)))!).toMatchObject({ state: 'failed', failureCode: 'RUN_STOPPED' });
    expect(await s.held()).toBe(0n);
    expect((await s.payOn(TWO, s.parties[0]!, next.attempt)).status).toBe('paid');
    expect(await s.held()).toBe(2_500n);
  });

  it('an attempt that outlives its run still pays while no other date has', async () => {
    const s = await setUp(rail);
    const old = await s.startOn(ONE);
    await db.query(`update org.allowance_run set status = 'failed', failures = 1 where workflow_id = $1`, [old.p.workflowId]);
    expect((await s.payOn(ONE, s.parties[0]!, old.attempt)).status).toBe('paid');
    await expect(s.startOn(TWO)).rejects.toMatchObject(REFUSED);
  });

  it('a preview and a run waiting for approval on another date take nothing', async () => {
    const s = await setUp(rail);
    const p = await preview(s.acts.forRun(s.scheduleId, ONE), s.scheduleId, ONE);
    await s.acts.recordRun(p, 'awaiting_second_approval');
    await preview(s.acts.forRun(s.scheduleId, THREE), s.scheduleId, THREE);
    expect(await s.runOn(TWO)).toMatchObject({ status: 'completed', paid: 1 });
    await expect(s.startOn(ONE)).rejects.toMatchObject(REFUSED);
  });
});

describe('the ledger rail (T-2321)', () => {
  it('a run the account could not cover is refused before it starts; once funded, another date pays', async () => {
    const s = await setUp('ledger', { holds: 0n });
    await expect(s.runOn(ONE)).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
    await s.fund(10_000n);
    expect(await s.runOn(TWO)).toMatchObject({ status: 'completed', paid: 1 });
  });

  it('a payment that stopped before its journal, under an ended run, does not hold the schedule', async () => {
    const s = await setUp('ledger');
    const { p } = await s.startOn(ONE);
    const t = await transfers.create({ idempotencyKey: transferKey(p.workflowId, s.parties[0]!), kind: 'allowance', toPartyId: s.parties[0]!, amount: s.amount }, clock);
    await transfers.apply(t.id, 'submit', clock);
    await db.query(`update org.allowance_run set status = 'failed' where workflow_id = $1`, [p.workflowId]);
    expect(await s.runOn(TWO)).toMatchObject({ status: 'completed', paid: 1 });
  });
});

describe('the per-diem rail (T-2321)', () => {
  it('a payment waiting at the bank holds the schedule to its date, and is paid by the resume pass, once', async () => {
    const s = await setUp('per_diem');
    bank.pendingPayment(transferKey(workflowId(s.scheduleId, ONE), s.parties[0]!));
    expect(await s.runOn(ONE)).toMatchObject({ status: 'running', pending: 1 });
    await expect(s.runOn(TWO)).rejects.toMatchObject(REFUSED);
    for (let i = 0; i < 3; i += 1) await resumePendingAllowances(resumeDeps(s.home!, s.acts), clock);
    expect(await s.statusOf(ONE)).toBe('completed');
    await expect(s.runOn(TWO)).rejects.toMatchObject(REFUSED);
    expect(await s.held()).toBe(2_500n);
  });

  it('a leg of an ended run that was made and not sent holds the schedule: it may still be sent', async () => {
    const s = await setUp('per_diem');
    const { p } = await s.startOn(ONE);
    const party = s.parties[0]!;
    const t = await transfers.create({ idempotencyKey: transferKey(p.workflowId, party), kind: 'allowance', toPartyId: party, amount: s.amount, note: creditNote(s.enrolments.get(party)!, s.home) }, clock);
    await db.query(`update org.allowance_run set status = 'failed' where workflow_id = $1`, [p.workflowId]);
    await expect(s.startOn(TWO)).rejects.toMatchObject(REFUSED);
    await transfers.apply(t.id, 'fail', clock, { failureCode: 'RUN_STOPPED', reason: 'run stopped' });
    expect(await s.runOn(TWO)).toMatchObject({ status: 'completed', paid: 1 });
  });

  it('the bank refuses the payment: the run pays nobody, and another date pays once the account is funded', async () => {
    const s = await setUp('per_diem', { holds: 0n });
    expect(await s.runOn(ONE)).toMatchObject({ status: 'failed', paid: 0, failures: 1 });
    await s.fund(10_000n);
    expect(await s.runOn(TWO)).toMatchObject({ status: 'completed', paid: 1 });
    expect(await s.held()).toBe(2_500n);
  });

  it('a run whose attempt crashed is taken over on its own date, and stays the only one', async () => {
    const s = await setUp('per_diem');
    await s.startOn(ONE);
    clock = new Date(clock.getTime() + ALLOWANCE_ATTEMPT_STALE_MS);
    await expect(s.startOn(TWO)).rejects.toMatchObject(REFUSED);
    expect(await s.runOn(ONE)).toMatchObject({ status: 'completed', paid: 1 });
    expect(await s.held()).toBe(2_500n);
  });
});
