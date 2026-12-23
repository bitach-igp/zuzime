// T-1811 (TST-INS-003, REQ-INS-003) on real Postgres, two connections as `club_app`: the stop of an allowance schedule beside the start of one of
// its runs, and beside a payment. Each side is parked right after it was granted the schedule's row until the other is seen waiting for it (bounded,
// never slept for): of a stop and a start one succeeds, and once the stop answered `stopped` no payment of the schedule is posted. PGlite is one
// connection and cannot overlap them. The same with none parked.
// Runs only when TEST_PG_URL (owner: seeds, the wait, the reads) and TEST_PG_URL_APP (`club_app`: the code under test) both name a migrated
// Postgres 16. Every party and key is random per run.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { ApprovalService } from '../../approvals/service.ts';
import { AuditService } from '../../audit/service.ts';
import type { StepUpService } from '../../auth/step-up.ts';
import { StaticFlags } from '../../billing/capabilities.ts';
import type { Database, QueryResult, SqlClient } from '../../db.ts';
import { AccountService } from '../../ledger/accounts.ts';
import { PostgresLedger } from '../../ledger/post.ts';
import { createPgDatabase, type PgDatabase } from '../../pg.ts';
import { decideKyb } from '../../test-institution.ts';
import { roundNames, tagTransaction, waitForLockWait } from '../../test-pg-wait.ts';
import { TransferService } from '../../transfers/service.ts';
import { allowanceRunHandlers } from '../allowance-runs.ts';
import { InstitutionCredit } from '../credit.ts';
import { KybGate } from '../kyb-gate.ts';
import { InstitutionKyb } from '../kyb.ts';
import { PostgresAllowanceActivities } from './activities.ts';
import { preview, transferKey, type Preview } from './workflow.ts';

const ownerUrl = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = ownerUrl && appUrl ? describe : describe.skip;
const NOW = new Date('2026-12-10T09:00:00Z');
const DATE = '2026-12-10';
const AMOUNT = money(20_000n, 'ILS');

/** The three places that take the schedule's row: the start and the stop to write by, a payment to share. */
const ROW_LOCK = /from org\.allowance_schedule where id = \$1 for no key update/;
const ROW_SHARE = /org\.allowance_schedule s .* for share of s/;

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

  beforeAll(async () => {
    owner = createPgDatabase(ownerUrl!, { max: 4 });
    appDb = createPgDatabase(appUrl!, { max: 8, statementTimeoutMs: 20_000 });
    expect((await appDb.query<{ u: string }>('select current_user as u')).rows[0]!.u).toBe('club_app');
  });
  afterAll(async () => {
    await owner?.close();
    await appDb?.close();
  });

  const servicesOn = (db: Database) => {
    const [ledger, approvals, audit] = [new PostgresLedger(db), new ApprovalService(db), new AuditService(db)];
    const accounts = new AccountService(db, ledger);
    const credit = new InstitutionCredit(db, approvals, audit, new KybGate(new InstitutionKyb(db, approvals, audit)));
    return { ledger, accounts, audit, credit, activities: new PostgresAllowanceActivities(db, ledger, accounts, approvals, new TransferService(db), credit, () => NOW) };
  };

  /** An institution holding enough, a schedule of one student and its run as previewed. */
  async function seeded() {
    const s = servicesOn(owner);
    const [institutionId, finance, student, scheduleId] = [uuidv7(), uuidv7(), uuidv7(), uuidv7()];
    await owner.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [institutionId]);
    await decideKyb(owner, institutionId);
    await owner.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'finance')`, [finance, institutionId]);
    await s.accounts.provisionMember(student);
    await owner.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Student', $3, 'active')`, [uuidv7(), institutionId, student]);
    await owner.query(`insert into org.allowance_schedule (id, institution_id, name, amount_minor, currency, cadence, member_filter, created_by) values ($1, $2, 'Weekly', $3, 'ILS', 'weekly', '[]', $4)`, [scheduleId, institutionId, AMOUNT.minor.toString(), finance]);
    await s.ledger.post({ idempotencyKey: `t1811-fund-${institutionId}`, kind: 'deposit', postings: [{ accountId: await s.accounts.systemAccount('partner_settlement', 'ILS'), currency: 'ILS', amountMinor: 100_000n }, { accountId: await s.accounts.institutionAccount(institutionId, 'ILS'), currency: 'ILS', amountMinor: -100_000n }] });
    const p: Preview = await preview(s.activities, scheduleId, DATE);
    const key = transferKey(p.workflowId, student);
    const stop = async (db: Database) => {
      const on = servicesOn(db);
      const handlers = allowanceRunHandlers({ activities: on.activities, credit: on.credit, flags: new StaticFlags(undefined, { 'institutions.money': true }), staffOf: async () => ({ institutionId, role: 'finance' }), db, identity: { findUsers: async () => new Map() }, stepUp: {} as StepUpService, audit: on.audit });
      const r = await handlers.stopAllowanceSchedule({ method: 'POST', path: '', params: { id: institutionId, scheduleId }, query: {}, headers: {}, body: undefined, principal: { partyId: finance, roles: ['org_finance'], sessionId: 's', deviceId: 'web' }, traceId: 't', now: NOW });
      const b = r.body as { status?: string | number; reason?: string };
      return r.status === 200 ? String(b.status) : `${r.status} ${b.reason}`;
    };
    const refusal = (e: unknown): string => (e as { reason?: string }).reason ?? (e as Error).message;
    const start = (db: Database) => servicesOn(db).activities.startRun(p).then((n) => `started ${n}`, refusal);
    const pay = (db: Database) => servicesOn(db).activities.payMember(p.workflowId, key, student, AMOUNT).then((v) => v.status as string, refusal);
    const state = async () => ({
      active: (await owner.query<{ active: boolean }>('select active from org.allowance_schedule where id = $1', [scheduleId])).rows[0]!.active,
      run: (await owner.query<{ status: string }>('select status from org.allowance_run where workflow_id = $1', [p.workflowId])).rows[0]!.status,
      journals: (await owner.query('select 1 from ledger.journal where idempotency_key = $1', [`${key}:settle`])).rowCount,
      audits: (await owner.query(`select 1 from audit.entry where action = 'institution.allowance_schedule.stop' and payload->>'scheduleId' = $1`, [scheduleId])).rowCount,
    });
    /** The run started, and another attempt's end closed it while this one still has the student to pay. */
    const closedOver = async () => {
      await s.activities.startRun(p);
      await s.activities.recordRun(p, 'failed', { failures: 1 });
    };
    return { stop, start, pay, state, closedOver };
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
    expect(await x.state()).toEqual({ active: true, run: 'running', journals: 0, audits: 0 });
    expect(await x.pay(appDb)).toBe('paid');
  });

  it('a stop that has the row makes the start wait: the schedule stops and the start is refused', async () => {
    const x = await seeded();
    expect(await inTurn(x.stop, ROW_LOCK, x.start, WAITS_TO_WRITE)).toEqual(['stopped', 'Schedule is not active']);
    expect(await x.state()).toEqual({ active: false, run: 'preview', journals: 0, audits: 1 });
  });

  it('a payment that has the row makes the stop wait: it is posted before the stop answers', async () => {
    const x = await seeded();
    await x.closedOver();
    expect(await inTurn(x.pay, ROW_SHARE, x.stop, WAITS_TO_WRITE)).toEqual(['paid', 'stopped']);
    expect(await x.state()).toEqual({ active: false, run: 'failed', journals: 1, audits: 1 });
  });

  it('a stop that has the row makes a payment wait: the schedule stops and nothing is posted', async () => {
    const x = await seeded();
    await x.closedOver();
    expect(await inTurn(x.stop, ROW_LOCK, x.pay, WAITS_TO_SHARE)).toEqual(['stopped', 'schedule_stopped']);
    expect(await x.state()).toEqual({ active: false, run: 'failed', journals: 0, audits: 1 });
  });

  it('two stops at once both answer stopped and leave one audit row', async () => {
    const x = await seeded();
    expect(await inTurn(x.stop, ROW_LOCK, x.stop, WAITS_TO_WRITE)).toEqual(['stopped', 'stopped']);
    expect(await x.state()).toMatchObject({ active: false, audits: 1 });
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
});
