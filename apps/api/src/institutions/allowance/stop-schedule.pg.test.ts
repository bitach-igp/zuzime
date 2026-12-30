// T-1811 (TST-INS-003, REQ-INS-003) on real Postgres, two connections as `club_app`: the stop of an allowance schedule beside the start of one of
// its runs, and beside a payment. Each side is parked right after it was granted the schedule's row until the other is seen waiting for it (bounded,
// never slept for): of a stop and a start one succeeds, and once the stop answered `stopped` no payment of the schedule is posted. PGlite is one
// connection and cannot overlap them. The same with none parked.
// T-2112 (REQ-INS-029): the stop beside the start of a per-diem payment, and two writers of one run row and of one payment row.
// T-2118 (REQ-INS-029): the resume pass ending a `created` leg beside the submit of that leg.
// T-2321 (REQ-INS-003): the starts of one `once` schedule on two dates, and a start beside a payment of an ended run on another date.
// T-2176 (REQ-INS-003): the worker taking a stopped ledger run beside the stop, a payment and a new start of that run. Its clock is years before every
// other file's, so its passes read only the rows of this block.
// Runs only when TEST_PG_URL (owner: seeds, the wait, the reads) and TEST_PG_URL_APP (`club_app`: the code under test) both name a migrated
// Postgres 16. Every party and key is random per run.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { MemberAccountSimulator } from '@zuz/ports';
import { ApprovalService } from '../../approvals/service.ts';
import { AuditService } from '../../audit/service.ts';
import type { StepUpService } from '../../auth/step-up.ts';
import { StaticFlags } from '../../billing/capabilities.ts';
import type { Database, QueryResult, SqlClient } from '../../db.ts';
import { AccountService } from '../../ledger/accounts.ts';
import { PostgresLedger } from '../../ledger/post.ts';
import { linkRef } from '../../ops/external-ref.ts';
import { createPgDatabase, type PgDatabase } from '../../pg.ts';
import { decideKyb } from '../../test-institution.ts';
import { roundNames, tagTransaction, waitForLockWait } from '../../test-pg-wait.ts';
import { freshSimulatorIds } from '../../test-sim-ids.ts';
import { TransferService } from '../../transfers/service.ts';
import { PERDIEM_ACCOUNT_REF } from '../../wallet/member-accounts.ts';
import { creditNote } from '../../wallet/per-diem-credit.ts';
import { allowanceRunHandlers } from '../allowance-runs.ts';
import { InstitutionCredit } from '../credit.ts';
import { KybGate } from '../kyb-gate.ts';
import { InstitutionKyb } from '../kyb.ts';
import { ALLOWANCE_ATTEMPT_STALE_MS, PostgresAllowanceActivities } from './activities.ts';
import { sweepOrphanLedgerLegs } from './orphan-legs.ts';
import { closeStoppedLedgerRuns, resumePendingAllowances } from './resume.ts';
import { AttemptSuperseded, preview, transferKey, workflowId, type Preview } from './workflow.ts';

const ownerUrl = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = ownerUrl && appUrl ? describe : describe.skip;
const NOW = new Date('2026-12-10T09:00:00Z');
const DATE = '2026-12-10';
const OTHER_DATE = '2026-12-11';
const ALREADY_RAN = 'This one-time schedule already has a run that paid or is under way';
const AMOUNT = money(20_000n, 'ILS');

/** The three places that take the schedule's row: the start and the stop to write by, a payment to share. */
const ROW_LOCK = /from org\.allowance_schedule where id = \$1 for no key update/;
const ROW_SHARE = /org\.allowance_schedule s .* for share of s/;
const RUN_INSERT = /insert into org\.allowance_run/;
const PAYMENT_INSERT = /insert into org\.allowance_payment/;
/** A transfer's row lock: an event's own, and the stop's over the schedule's open transfers. */
const EVENT_LOCK = /from ops\.transfer where id = \$1 for update/;
const OPEN_LOCK = /from ops\.transfer where kind = 'allowance' .* order by id for update/;
/** The run lock: a start's, a ledger payment's and the worker's. */
const RUN_LOCK = /hashtextextended\('allowance-run:'/;
/** A ledger payment's read of the institution's money, inside its posting transaction and before its journal. */
const POSTING = /a\.type = 'institution_master'/;
const LONG_AGO = new Date('2001-01-01T00:00:00Z');
const STALE = new Date(LONG_AGO.getTime() + ALLOWANCE_ATTEMPT_STALE_MS);

/** Parks once, right after the first statement that matches was answered, until `release`. */
function park(match: RegExp) {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let enter!: () => void;
  const entered = new Promise<void>((r) => (enter = r));
  let held = false;
  const after = async (sql: string): Promise<void> => {
    if (held || !match.test(sql)) return;
    held = true;
    enter();
    await gate;
  };
  return { entered, release, after };
}
type Park = ReturnType<typeof park>;
/** The pool as one process sees it: every transaction carries its name, and a lock that is not granted in time is an error. */
const side = (base: Database, name: string, at?: Park): Database => {
  const transaction = <T,>(fn: (tx: SqlClient) => Promise<T>): Promise<T> =>
    base.transaction(async (raw) => {
      await raw.query(`set local lock_timeout = '15s'`);
      await tagTransaction(raw, name);
      return fn({
        query: async <R,>(t: string, p?: readonly unknown[]): Promise<QueryResult<R>> => {
          const r = await raw.query<R>(t, p);
          await at?.after(t);
          return r;
        },
      });
    });
  return { transaction, query: (t, p) => transaction((tx) => tx.query(t, p)) };
};

run('the stop of an allowance schedule on real Postgres', { timeout: 60_000 }, () => {
  let owner: PgDatabase;
  let appDb: PgDatabase;
  const bank = new MemberAccountSimulator();

  beforeAll(async () => {
    freshSimulatorIds([bank]);
    owner = createPgDatabase(ownerUrl!, { max: 4 });
    appDb = createPgDatabase(appUrl!, { max: 8, statementTimeoutMs: 20_000 });
    expect((await appDb.query<{ u: string }>('select current_user as u')).rows[0]!.u).toBe('club_app');
  });
  afterAll(async () => {
    await owner?.close();
    await appDb?.close();
  });

  const servicesOn = (db: Database, clock: Date = NOW) => {
    const [ledger, approvals, audit] = [new PostgresLedger(db), new ApprovalService(db), new AuditService(db)];
    const accounts = new AccountService(db, ledger);
    const credit = new InstitutionCredit(db, approvals, audit, new KybGate(new InstitutionKyb(db, approvals, audit)));
    return { ledger, accounts, audit, credit, activities: new PostgresAllowanceActivities(db, ledger, accounts, approvals, new TransferService(db), credit, () => clock) };
  };

  /** An institution holding enough, a schedule of one student and its run as previewed. */
  async function seeded(cadence: 'weekly' | 'once' = 'weekly') {
    const s = servicesOn(owner);
    const [institutionId, finance, student, scheduleId] = [uuidv7(), uuidv7(), uuidv7(), uuidv7()];
    await owner.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [institutionId]);
    await decideKyb(owner, institutionId);
    await owner.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'finance')`, [finance, institutionId]);
    await s.accounts.provisionMember(student);
    await owner.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Student', $3, 'active')`, [uuidv7(), institutionId, student]);
    await owner.query(`insert into org.allowance_schedule (id, institution_id, name, amount_minor, currency, cadence, member_filter, created_by) values ($1, $2, 'Weekly', $3, 'ILS', $5, '[]', $4)`, [scheduleId, institutionId, AMOUNT.minor.toString(), finance, cadence]);
    await s.ledger.post({ idempotencyKey: `t1811-fund-${institutionId}`, kind: 'deposit', postings: [{ accountId: await s.accounts.systemAccount('partner_settlement', 'ILS'), currency: 'ILS', amountMinor: 100_000n }, { accountId: await s.accounts.institutionAccount(institutionId, 'ILS'), currency: 'ILS', amountMinor: -100_000n }] });
    const p: Preview = await preview(s.activities, scheduleId, DATE);
    const key = transferKey(p.workflowId, student);
    const stop = stopper(institutionId, finance, scheduleId);
    const start = (db: Database) => servicesOn(db).activities.startRun(p).then((n) => `started ${n}`, refusal);
    const pay = (db: Database) => servicesOn(db).activities.payMember(p.workflowId, key, student, AMOUNT).then((v) => v.status as string, refusal);
    const state = async () => ({
      active: (await owner.query<{ active: boolean }>('select active from org.allowance_schedule where id = $1', [scheduleId])).rows[0]!.active,
      run: (await owner.query<{ status: string }>('select status from org.allowance_run where workflow_id = $1', [p.workflowId])).rows[0]!.status,
      journals: (await owner.query('select 1 from ledger.journal where idempotency_key = $1', [`${key}:settle`])).rowCount,
      transfer: await transferOf(key),
      audits: (await owner.query(`select 1 from audit.entry where action = 'institution.allowance_schedule.stop' and payload->>'scheduleId' = $1`, [scheduleId])).rowCount,
    });
    /** The run started, and another attempt's end closed it while this one still has the student to pay. */
    const closedOver = async () => {
      await s.activities.startRun(p);
      await s.activities.recordRun(p, 'failed', { failures: 1 });
    };
    /** The start of the schedule on another date; `ALREADY_RAN` when the schedule is held to the first one. */
    const other: Preview = { ...p, workflowId: workflowId(scheduleId, OTHER_DATE), runDate: OTHER_DATE };
    if (cadence === 'once') await s.activities.recordRun(other, 'preview');
    const startOther = (db: Database) => servicesOn(db).activities.startRun(other).then((n) => `started ${n}`, refusal);
    return { startOther, stop, start, pay, state, closedOver, institutionId, scheduleId, student, key, p, activities: (db: Database) => servicesOn(db).activities };
  }

  const refusal = (e: unknown): string => (e as { reason?: string }).reason ?? (e as Error).message;
  const transferOf = async (key: string) => (await owner.query<{ state: string }>('select state from ops.transfer where idempotency_key = $1', [key])).rows[0]?.state;
  /** The finance stop, through its handler: `stopped`, or the refusal's status and reason. */
  const stopper = (institutionId: string, finance: string, scheduleId: string) => async (db: Database) => {
    const on = servicesOn(db);
    const handlers = allowanceRunHandlers({ activities: on.activities, credit: on.credit, flags: new StaticFlags(undefined, { 'institutions.money': true }), staffOf: async () => ({ institutionId, role: 'finance' }), db, identity: { findUsers: async () => new Map() }, stepUp: {} as StepUpService, audit: on.audit });
    const r = await handlers.stopAllowanceSchedule({ method: 'POST', path: '', params: { id: institutionId, scheduleId }, query: {}, headers: {}, body: undefined, principal: { partyId: finance, roles: ['org_finance'], sessionId: 's', deviceId: 'web' }, traceId: 't', now: NOW });
    const b = r.body as { status?: string | number; reason?: string };
    return r.status === 200 ? String(b.status) : `${r.status} ${b.reason}`;
  };

  /** A per-diem run of one student with an account and a funded home, closed with the student still to pay. */
  async function perDiem(cadence: 'weekly' | 'once' = 'weekly') {
    const s = servicesOn(owner);
    const [institutionId, finance, student, enrolment, scheduleId] = [uuidv7(), uuidv7(), uuidv7(), uuidv7(), uuidv7()];
    const home = `h:t2112-${scheduleId}`;
    const usd = money(2_500n, 'USD');
    await owner.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [institutionId]);
    await decideKyb(owner, institutionId);
    await owner.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Student', $3, 'active')`, [enrolment, institutionId, student]);
    await owner.query(`insert into org.allowance_schedule (id, institution_id, name, amount_minor, currency, cadence, member_filter, created_by) values ($1, $2, 'Per diem', $3, 'USD', $5, '[]', $4)`, [scheduleId, institutionId, usd.minor.toString(), finance, cadence]);
    bank.fundHome(home, money(10_000n, 'USD'));
    const opened = await bank.openAccount({ subjectId: enrolment, homeRef: home, owner: { firstName: 'Test', lastName: 'Owner', email: 'owner@example.test', mobile: '+14155550123' } }, `open-${enrolment}`);
    if (!('accountRef' in opened)) throw new Error('no account');
    await linkRef(owner, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolment, provider: 'simulator', externalId: opened.accountRef });
    const on = (db: Database, homeNow: string = home) => {
      const { ledger, accounts, audit, credit } = servicesOn(db);
      const approvals = new ApprovalService(db);
      const kyb = new KybGate(new InstitutionKyb(db, approvals, audit));
      const flags = new StaticFlags(undefined, { 'wallet.perDiem': true });
      return new PostgresAllowanceActivities(db, ledger, accounts, approvals, new TransferService(db), credit, () => NOW, { flags, port: bank, provider: 'simulator', kyb, homeOf: async () => homeNow });
    };
    const p = await preview(s.activities, scheduleId, DATE);
    const attempt = await on(owner).startRun(p);
    await owner.query(`update org.allowance_run set status = 'failed' where workflow_id = $1`, [p.workflowId]);
    const key = transferKey(p.workflowId, student);
    const pay = (db: Database) => on(db).payMember(p.workflowId, key, student, usd, attempt).then((v) => v.status as string, refusal);
    const held = async () => (await bank.account(opened.accountRef)).balance.minor;
    /** The student's leg as an attempt that ended before its submit left it. */
    const createdLeg = () => new TransferService(owner).create({ idempotencyKey: key, kind: 'allowance', toPartyId: student, amount: usd, note: creditNote(enrolment, home) }, NOW);
    /** That leg with its pending row, first in the resume pass's queue (a later call takes an earlier place). */
    const waiting = async () => {
      await createdLeg();
      await on(owner).recordPayment(p.workflowId, student, key, 'pending', 1);
      await owner.query(`update org.allowance_payment set updated_at = timestamptz '2000-01-01' - (clock_timestamp() - timestamptz '2000-01-01') where transfer_key = $1`, [key]);
    };
    /** One pass of the resume worker over that row alone, after the institution's home became another chapter. */
    const resumeMoved = (db: Database) => {
      const homeNow = `${home}-moved`;
      const flags = new StaticFlags(undefined, { 'wallet.perDiem': true });
      const deps = { db, flags, transfers: new TransferService(db), port: bank, provider: 'simulator', homeOf: async () => homeNow, payments: on(db, homeNow) };
      return resumePendingAllowances(deps, NOW, 1).then((r) => `paid ${r.paid} failed ${r.failed}`, refusal);
    };
    /** The start of the schedule on another date; `ALREADY_RAN` when the schedule is held to the first one. */
    const other = await preview(s.activities, scheduleId, OTHER_DATE);
    const startOther = (db: Database) => on(db).startRun(other).then((n) => `started ${n}`, refusal);
    return { startOther, stop: stopper(institutionId, finance, scheduleId), pay, key, held, createdLeg, waiting, resumeMoved };
  }

  /** `first` is parked with the row until `second` waits for it; both answers. */
  async function inTurn(first: (db: Database) => Promise<string>, lock: RegExp, second: (db: Database) => Promise<string>, waitsIn: string): Promise<[string, string]> {
    const names = roundNames('t1811', 'first', 'second');
    const at = park(lock);
    const a = first(side(appDb, names.first, at));
    a.catch(() => undefined);
    let b: Promise<string> | undefined;
    try {
      await Promise.race([at.entered, a.then((x) => { throw new Error(`the first answered ${x} before it had the row`); })]);
      b = second(side(appDb, names.second));
      b.catch(() => undefined);
      await waitForLockWait(owner, { like: waitsIn, waiter: names.second, holder: names.first });
    } finally {
      at.release();
      await Promise.allSettled([a, b]);
    }
    return [await a, await b!];
  }
  const WAITS_TO_WRITE = '%org.allowance_schedule%for no key update%';
  const WAITS_TO_SHARE = '%org.allowance_schedule%for share of s%';

  it('a start that has the row makes the stop wait: the run starts, the stop answers 409 run_in_progress and the run still pays', async () => {
    const x = await seeded();
    expect(await inTurn(x.start, ROW_LOCK, x.stop, WAITS_TO_WRITE)).toEqual(['started 0', '409 run_in_progress']);
    expect(await x.state()).toEqual({ active: true, run: 'running', journals: 0, transfer: undefined, audits: 0 });
    expect(await x.pay(appDb)).toBe('paid');
  });

  it('a stop that has the row makes the start wait: the schedule stops and the start is refused', async () => {
    const x = await seeded();
    expect(await inTurn(x.stop, ROW_LOCK, x.start, WAITS_TO_WRITE)).toEqual(['stopped', 'Schedule is not active']);
    expect(await x.state()).toEqual({ active: false, run: 'preview', journals: 0, transfer: undefined, audits: 1 });
  });

  it('a payment that has the row makes the stop wait: it is posted before the stop answers', async () => {
    const x = await seeded();
    await x.closedOver();
    expect(await inTurn(x.pay, ROW_SHARE, x.stop, WAITS_TO_WRITE)).toEqual(['paid', 'stopped']);
    expect(await x.state()).toEqual({ active: false, run: 'failed', journals: 1, transfer: 'settled', audits: 1 });
  });

  it('a stop that has the row makes a payment wait: the schedule stops and nothing is posted', async () => {
    const x = await seeded();
    await x.closedOver();
    expect(await inTurn(x.stop, ROW_LOCK, x.pay, WAITS_TO_SHARE)).toEqual(['stopped', 'schedule_stopped']);
    expect(await x.state()).toEqual({ active: false, run: 'failed', journals: 0, transfer: 'failed', audits: 1 });
  });

  it('two stops at once both answer stopped and leave one audit row', async () => {
    const x = await seeded();
    expect(await inTurn(x.stop, ROW_LOCK, x.stop, WAITS_TO_WRITE)).toEqual(['stopped', 'stopped']);
    expect(await x.state()).toMatchObject({ active: false, audits: 1 });
  });

  it('two dates of a `once` schedule: the start that has the row makes the other wait, and the other is refused, whichever is first', async () => {
    for (const first of ['start', 'startOther'] as const) {
      const x = await seeded('once');
      // The institution's lock is taken before the row, so the second waits there; without the first one's commit it reads nothing.
      expect(await inTurn(x[first], ROW_LOCK, x[first === 'start' ? 'startOther' : 'start'], '%pg_advisory_xact_lock%')).toEqual(['started 0', ALREADY_RAN]);
      expect((await owner.query(`select 1 from org.allowance_run where schedule_id = $1 and status = 'running'`, [x.scheduleId])).rowCount).toBe(1);
    }
  });

  it('two dates of a `once` schedule at once, none parked: exactly one starts, every time', async () => {
    for (let i = 0; i < 12; i += 1) {
      const x = await seeded('once');
      const both = i % 2 === 0 ? [x.start, x.startOther] : [x.startOther, x.start];
      expect((await Promise.all(both.map((f, n) => f(side(appDb, `t2321-any-${n}`))))).sort()).toEqual([ALREADY_RAN, 'started 0'].sort());
    }
  });

  it('a payment of an ended run that has the row makes the start of another date wait: it is posted, and that start is refused', async () => {
    const x = await seeded('once');
    await x.closedOver();
    expect(await inTurn(x.pay, ROW_SHARE, x.startOther, WAITS_TO_WRITE)).toEqual(['paid', ALREADY_RAN]);
    expect(await x.state()).toMatchObject({ journals: 1, transfer: 'settled' });
  });

  it('a start of another date that has the row makes a payment of an ended run wait: it is refused and nothing is posted', async () => {
    const x = await seeded('once');
    await x.closedOver();
    expect(await inTurn(x.startOther, ROW_LOCK, x.pay, WAITS_TO_SHARE)).toEqual(['started 0', 'run_stopped']);
    expect(await x.state()).toMatchObject({ journals: 0, transfer: 'failed' });
  });

  it('the same two on the per-diem rail: the payment is at the bank or never asked for, and one of the two pays', async () => {
    const x = await perDiem('once');
    expect(await inTurn(x.pay, ROW_SHARE, x.startOther, WAITS_TO_WRITE)).toEqual(['paid', ALREADY_RAN]);
    expect(await x.held()).toBe(2_500n);
    const y = await perDiem('once');
    expect(await inTurn(y.startOther, ROW_LOCK, y.pay, WAITS_TO_SHARE)).toEqual(['started 0', 'run_stopped']);
    expect([await transferOf(y.key), await y.held()]).toEqual(['failed', 0n]);
  });

  it('a stop and a start at once, none parked: exactly one succeeds, every time', async () => {
    for (let i = 0; i < 12; i += 1) {
      const x = await seeded();
      const both = i % 2 === 0 ? [x.stop, x.start] : [x.start, x.stop];
      const answers = (await Promise.all(both.map((f, n) => f(side(appDb, `t1811-any-${n}`))))).sort();
      expect([['409 run_in_progress', 'started 0'], ['Schedule is not active', 'stopped']]).toContainEqual(answers);
      const now = await x.state();
      expect([now.active, now.run]).toEqual(answers.includes('stopped') ? [false, 'preview'] : [true, 'running']);
    }
  });

  it('a per-diem payment that has the row makes the stop wait: its leg is committed when the stop reads, and is sent with the stop refused, or ended with the bank not asked', async () => {
    const x = await perDiem();
    bank.pendingPayment(x.key);
    const answers = await inTurn(x.pay, ROW_SHARE, x.stop, WAITS_TO_WRITE);
    expect([['pending', '409 run_in_progress'], ['schedule_stopped', 'stopped']]).toContainEqual(answers);
    if (answers[1] === 'stopped') {
      expect([await transferOf(x.key), await x.held()]).toEqual(['failed', 0n]);
    } else {
      expect(await x.pay(appDb)).toBe('paid');
      expect(await x.stop(appDb)).toBe('stopped');
      expect([await transferOf(x.key), await x.held()]).toEqual(['settled', 2_500n]);
    }
  });

  it('a submit that has the leg makes the stop wait: the stop answers 409 until the bank has ended the payment', async () => {
    const x = await perDiem();
    await x.createdLeg();
    bank.pendingPayment(x.key);
    expect(await inTurn(x.pay, EVENT_LOCK, x.stop, '%from ops.transfer%order by id for update%')).toEqual(['pending', '409 run_in_progress']);
    expect(await x.pay(appDb)).toBe('paid');
    expect(await x.stop(appDb)).toBe('stopped');
    expect([await transferOf(x.key), await x.held()]).toEqual(['settled', 2_500n]);
  });

  it('a stop that has a `created` leg makes its submit wait: the leg ends failed and the bank is not asked', async () => {
    const x = await perDiem();
    await x.createdLeg();
    expect(await inTurn(x.stop, OPEN_LOCK, x.pay, '%from ops.transfer where id = % for update%')).toEqual(['stopped', 'schedule_stopped']);
    expect([await transferOf(x.key), await x.held()]).toEqual(['failed', 0n]);
  });

  it('a stop that has the row makes the start of a per-diem payment wait: it is refused with a failed transfer and the bank is not asked', async () => {
    const x = await perDiem();
    expect(await inTurn(x.stop, ROW_LOCK, x.pay, WAITS_TO_SHARE)).toEqual(['stopped', 'schedule_stopped']);
    expect([await transferOf(x.key), await x.held()]).toEqual(['failed', 0n]);
  });

  it('a resume pass that has a `created` leg makes its submit wait: the leg ends failed and the bank is not asked', async () => {
    const x = await perDiem();
    await x.waiting();
    expect(await inTurn(x.resumeMoved, EVENT_LOCK, x.pay, '%from ops.transfer where id = % for update%')).toEqual(['paid 0 failed 1', 'home_changed']);
    expect([await transferOf(x.key), await x.held()]).toEqual(['failed', 0n]);
  });

  it('a submit that has the leg makes the resume pass wait: the leg is not ended, and is sent and paid once', async () => {
    const x = await perDiem();
    await x.waiting();
    const [paid, passed] = await inTurn(x.pay, EVENT_LOCK, x.resumeMoved, '%from ops.transfer where id = % for update%');
    expect(paid).toBe('paid');
    expect(passed).toMatch(/^paid [01] failed 0$/);
    expect([await transferOf(x.key), await x.held()]).toEqual(['settled', 2_500n]);
  });

  /** `first` is parked after its insert until `second` waits for it; neither fails. */
  async function twoWriters(first: (db: Database) => Promise<unknown>, insert: RegExp, second: (db: Database) => Promise<unknown>, waitsIn: string): Promise<void> {
    const done = (f: (db: Database) => Promise<unknown>) => (db: Database) => f(db).then(() => 'written', refusal);
    expect(await inTurn(done(first), insert, done(second), waitsIn)).toEqual(['written', 'written']);
  }

  it('two writers of one run row end in one row, with no error', async () => {
    const x = await seeded();
    await owner.query('delete from org.allowance_run where workflow_id = $1', [x.p.workflowId]);
    const write = (status: 'preview' | 'running') => (db: Database) => x.activities(db).recordRun(x.p, status);
    await twoWriters(write('running'), RUN_INSERT, write('preview'), '%insert into org.allowance_run%');
    expect((await owner.query('select status from org.allowance_run where schedule_id = $1', [x.scheduleId])).rows).toEqual([{ status: 'running' }]);
    for (let i = 0; i < 12; i += 1) {
      const y = await seeded();
      await owner.query('delete from org.allowance_run where workflow_id = $1', [y.p.workflowId]);
      await Promise.all([0, 1, 2, 3].map((n) => y.activities(side(appDb, `t2112-run-${n}`)).recordRun(y.p, 'preview')));
      expect((await owner.query('select 1 from org.allowance_run where schedule_id = $1', [y.scheduleId])).rowCount).toBe(1);
    }
  });

  it('two writers of one payment row end in one row, with no error; a paid row stays paid, whichever comes first', async () => {
    for (const order of [['paid', 'failed'], ['failed', 'paid']] as const) {
      const x = await seeded();
      await x.closedOver();
      const write = (status: 'paid' | 'failed') => (db: Database) => x.activities(db).recordPayment(x.p.workflowId, x.student, x.key, status, 1);
      await twoWriters(write(order[0]), PAYMENT_INSERT, write(order[1]), '%insert into org.allowance_payment%');
      expect((await owner.query('select status from org.allowance_payment where workflow_id = $1', [x.p.workflowId])).rows).toEqual([{ status: 'paid' }]);
    }
  });

  /** A started ledger run whose attempt is older than an attempt may take, seen from `STALE`. */
  async function stoppedRun() {
    const x = await seeded();
    const at = (db: Database, clock: Date) => servicesOn(db, clock).activities;
    const attempt = await at(owner, LONG_AGO).startRun(x.p);
    // First in the pass's queue (a later call takes an earlier place), so the park holds this run's lock whatever an earlier round left.
    await owner.query(`update org.allowance_run set started_at = timestamptz '1900-01-01' - (clock_timestamp() - timestamptz '1900-01-01') where workflow_id = $1`, [x.p.workflowId]);
    const take = (db: Database) => closeStoppedLedgerRuns({ db }, STALE).then((r) => (r.closed.includes(x.p.workflowId) ? 'taken' : 'left'), refusal);
    const payment = (db: Database, by = attempt) => at(db, LONG_AGO).payMember(x.p.workflowId, x.key, x.student, AMOUNT, by).then((v) => v.status as string, refusal);
    /** The student's transfer as an attempt that ended before its journal left it. */
    const submitted = async () => {
      const transfers = new TransferService(owner);
      const t = await transfers.create({ idempotencyKey: x.key, kind: 'allowance', toPartyId: x.student, amount: AMOUNT }, LONG_AGO);
      await transfers.apply(t.id, 'submit', LONG_AGO);
    };
    const restart = (db: Database) => at(db, STALE).startRun(x.p).then((n) => `started ${n}`, refusal);
    const row = async () => (await owner.query<{ status: string }>('select status from org.allowance_payment where workflow_id = $1', [x.p.workflowId])).rows.map((r) => r.status);
    return { ...x, take, payment, submitted, restart, row };
  }
  const WAITS_FOR_RUN = '%pg_advisory_xact_lock%allowance-run:%';

  it('a stop while the worker takes the run answers 409; after it the run has ended and the stop goes through', async () => {
    const x = await stoppedRun();
    await x.submitted();
    const names = roundNames('t2176', 'worker');
    const at = park(RUN_LOCK);
    const taking = x.take(side(appDb, names.worker, at));
    try {
      await at.entered;
      expect(await x.stop(appDb)).toBe('409 run_in_progress');
    } finally {
      at.release();
    }
    expect(await taking).toBe('taken');
    expect(await x.stop(appDb)).toBe('stopped');
    expect([await x.state(), await x.row()]).toEqual([{ active: false, run: 'failed', journals: 0, transfer: 'failed', audits: 1 }, ['failed']]);
  });

  it.each(['stop', 'sweep'] as const)('a stop against the orphan sweep on one open transfer, the %s first: it ends failed once, with one row', async (first) => {
    const x = await stoppedRun();
    await x.submitted();
    await x.activities(owner).recordRun(x.p, 'failed', { failures: 1 });
    // The pass's own count covers every run of this block's years, so this transfer is judged by who ended it.
    const sweep = (db: Database) => sweepOrphanLedgerLegs({ db }, new Date(STALE.getTime() + 1)).then(() => 'swept', refusal);
    const answers =
      first === 'stop' ? await inTurn(x.stop, OPEN_LOCK, sweep, '%from ops.transfer where id = % for update%') : await inTurn(sweep, /from ops\.transfer where id = \$1 and not .* for update/, x.stop, '%from ops.transfer%order by id for update%');
    expect(answers).toEqual(first === 'stop' ? ['stopped', 'swept'] : ['swept', 'stopped']);
    expect([await x.state(), await x.row()]).toEqual([{ active: false, run: 'failed', journals: 0, transfer: 'failed', audits: 1 }, ['failed']]);
    expect((await owner.query('select failure_code from ops.transfer where idempotency_key = $1', [x.key])).rows).toEqual([{ failure_code: first === 'stop' ? 'SCHEDULE_STOPPED' : 'RUN_STOPPED' }]);
  });

  it('a payment that has the run lock makes the worker wait: it is posted, and the run closes with it paid', async () => {
    const x = await stoppedRun();
    expect(await inTurn(x.payment, RUN_LOCK, x.take, WAITS_FOR_RUN)).toEqual(['paid', 'taken']);
    expect([await x.state(), await x.row()]).toEqual([{ active: true, run: 'completed', journals: 1, transfer: 'settled', audits: 0 }, ['paid']]);
  });

  it('a worker that has the run lock makes the payment wait: nothing is posted for the attempt it took', async () => {
    const x = await stoppedRun();
    expect(await inTurn(x.take, RUN_LOCK, x.payment, WAITS_FOR_RUN)).toEqual(['taken', 'attempt_superseded']);
    expect(await x.state()).toEqual({ active: true, run: 'failed', journals: 0, transfer: 'failed', audits: 0 });
  });

  it('a new start that has the run lock makes the worker wait: the run it works on is not taken', async () => {
    const x = await stoppedRun();
    await x.submitted();
    expect(await inTurn(x.restart, RUN_LOCK, x.take, WAITS_FOR_RUN)).toEqual(['started 1', 'left']);
    expect(await x.state()).toEqual({ active: true, run: 'running', journals: 0, transfer: 'submitted', audits: 0 });
    // Ended, so no later pass of this file reads it.
    await x.activities(owner).recordRun(x.p, 'failed', { failures: 1 });
    await owner.query(`update ops.transfer set created_at = now() where idempotency_key = $1`, [x.key]);
  });

  /** `base`, held once right after a transaction that refused a superseded attempt has rolled back: its locks are gone, what it does next has not run. */
  const heldAfterRefusal = (base: Database) => {
    const at = park(/^superseded$/);
    const db: Database = {
      query: base.query,
      transaction: (fn) =>
        base.transaction(fn).catch(async (e: unknown) => {
          if (e instanceof AttemptSuperseded) await at.after('superseded');
          throw e;
        }),
    };
    return { db, ...at };
  };

  it('a take, a new start, then both attempts on one key: the new one posts while the old one is refused, and the transfer is settled', async () => {
    const x = await stoppedRun();
    expect(await x.take(appDb)).toBe('taken');
    expect(await x.restart(appDb)).toBe('started 1');
    const names = roundNames('t2176', 'old', 'new');
    const refused = heldAfterRefusal(side(appDb, names.old));
    const older = x.payment(refused.db);
    const at = park(POSTING);
    let newer: Promise<string> | undefined;
    try {
      await refused.entered;
      newer = x.payment(side(appDb, names.new, at), 1);
      await at.entered;
      refused.release();
      // The old attempt waits for the new one's run lock, or has ended.
      await Promise.race([older, waitForLockWait(owner, { like: WAITS_FOR_RUN, waiter: names.old, holder: names.new }).catch(() => undefined)]);
    } finally {
      refused.release();
      at.release();
      await Promise.allSettled([older, newer]);
    }
    expect([await older, await newer!]).toEqual(['attempt_superseded', 'paid']);
    expect(await x.state()).toMatchObject({ journals: 1, transfer: 'settled' });
    await x.activities(owner).recordRun(x.p, 'failed', { failures: 1 });
  });

  it('an old attempt refused after a new start leaves the transfer to that start, which pays it', async () => {
    const x = await stoppedRun();
    expect(await x.take(appDb)).toBe('taken');
    expect(await x.restart(appDb)).toBe('started 1');
    expect(await x.payment(appDb)).toBe('attempt_superseded');
    expect(await x.state()).toMatchObject({ journals: 0, transfer: 'submitted' });
    expect(await x.payment(appDb, 1)).toBe('paid');
    expect(await x.state()).toMatchObject({ journals: 1, transfer: 'settled' });
    await x.activities(owner).recordRun(x.p, 'failed', { failures: 1 });
  });

  it("while a payment posts it holds its transfer's row: an end of the transfer waits, then finds the journal", async () => {
    const x = await stoppedRun();
    const names = roundNames('t2176', 'pay', 'end');
    const at = park(POSTING);
    const paying = x.payment(side(appDb, names.pay, at));
    let ending: Promise<string> | undefined;
    try {
      await at.entered;
      const transfers = new TransferService(side(appDb, names.end));
      const t = (await transfers.byKey(x.key))!;
      const posted = async (tx: SqlClient) => {
        if ((await tx.query('select 1 from ledger.journal where idempotency_key = $1', [`${x.key}:settle`])).rowCount > 0) throw new Error('posted');
      };
      ending = transfers.apply(t.id, 'fail', LONG_AGO, { failureCode: 'RUN_STOPPED', guard: posted }).then(() => 'ended', refusal);
      await waitForLockWait(owner, { like: '%from ops.transfer where id = % for update%', waiter: names.end, holder: names.pay });
    } finally {
      at.release();
      await Promise.allSettled([paying, ending]);
    }
    expect([await paying, await ending!]).toEqual(['paid', 'posted']);
    expect(await x.state()).toMatchObject({ journals: 1, transfer: 'settled' });
    await x.activities(owner).recordRun(x.p, 'completed');
  });

  it('the end of a refused attempt holds the run lock: a new start waits for it, and finds the transfer ended', async () => {
    const x = await stoppedRun();
    expect(await x.take(appDb)).toBe('taken');
    expect(await inTurn(x.payment, /s\.seq > \$3::int/, x.restart, WAITS_FOR_RUN)).toEqual(['attempt_superseded', 'started 1']);
    expect(await x.payment(appDb, 1)).toBe('run_stopped');
    expect(await x.state()).toMatchObject({ journals: 0, transfer: 'failed' });
    await x.activities(owner).recordRun(x.p, 'failed', { failures: 1 });
  });
});
