// T-2333 (TST-INS-004, REQ-INS-004, PRV-207) on real Postgres, separate connections as `club_app`: two finance members ask for one run at the same
// time. They make one request between them, with two approvals, and each beneficiary is paid once. PGlite is one connection and cannot overlap them:
// here the first is parked holding the run lock until the second is seen waiting for it. The same with none parked.
// Runs only when TEST_PG_URL (owner: seeds, the wait, the reads) and TEST_PG_URL_APP (`club_app`: the code under test) both name a migrated
// Postgres 16. Every party and key is random per run.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { ApprovalService } from '../../approvals/service.ts';
import { AuditService } from '../../audit/service.ts';
import type { Database, SqlClient } from '../../db.ts';
import { AccountService } from '../../ledger/accounts.ts';
import { PostgresLedger } from '../../ledger/post.ts';
import { createPgDatabase, type PgDatabase } from '../../pg.ts';
import { decideKyb } from '../../test-institution.ts';
import { roundNames, tagTransaction, waitForLockWait } from '../../test-pg-wait.ts';
import { TransferService } from '../../transfers/service.ts';
import { InstitutionCredit } from '../credit.ts';
import { KybGate } from '../kyb-gate.ts';
import { InstitutionKyb } from '../kyb.ts';
import { PostgresAllowanceActivities } from './activities.ts';
import { preview, run as runAllowance, workflowId } from './workflow.ts';

const ownerUrl = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = ownerUrl && appUrl ? describe : describe.skip;
const NOW = new Date('2026-12-10T09:00:00Z');
const DATE = '2026-12-10';
const AMOUNT = money(200_000n, 'ILS');
const RUN_LOCK = /hashtextextended\('allowance-run:'/;

/** The pool as one process sees it: its transactions carry `name`, and `after` runs once each statement was answered. */
const side = (base: Database, name: string, after: (sql: string) => Promise<void> = async () => undefined): Database => {
  const transaction = <T,>(fn: (tx: SqlClient) => Promise<T>): Promise<T> =>
    base.transaction(async (raw) => {
      await raw.query(`set local lock_timeout = '15s'`);
      await tagTransaction(raw, name);
      return fn({
        query: async <R,>(t: string, p?: readonly unknown[]) => {
          const r = await raw.query<R>(t, p);
          await after(t);
          return r;
        },
      });
    });
  return { transaction, query: (t, p) => transaction((tx) => tx.query(t, p)) };
};

run('two finance members ask for one allowance run at once, on real Postgres', { timeout: 60_000 }, () => {
  let owner: PgDatabase;
  let appDb: PgDatabase;
  beforeAll(async () => {
    owner = createPgDatabase(ownerUrl!, { max: 4 });
    appDb = createPgDatabase(appUrl!, { max: 12, statementTimeoutMs: 20_000 });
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
    return { ledger, accounts, activities: new PostgresAllowanceActivities(db, ledger, accounts, approvals, new TransferService(db), credit, () => NOW) };
  };

  /** A funded institution with a run approved for two beneficiaries and not started, and a third one since: ₪6,000.00 in all. */
  async function seeded() {
    const s = servicesOn(owner);
    const [institutionId, one, two, scheduleId] = [uuidv7(), uuidv7(), uuidv7(), uuidv7()];
    await owner.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [institutionId]);
    await decideKyb(owner, institutionId);
    await owner.query(`insert into org.staff (party_id, institution_id, role) values ($1, $3, 'finance'), ($2, $3, 'finance')`, [one, two, institutionId]);
    const students: string[] = [];
    const join = async () => {
      const student = uuidv7();
      students.push(student);
      await s.accounts.provisionMember(student);
      await owner.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Student', $3, 'active')`, [uuidv7(), institutionId, student]);
    };
    await join();
    await join();
    await owner.query(`insert into org.allowance_schedule (id, institution_id, name, amount_minor, currency, cadence, member_filter, created_by) values ($1, $2, 'Weekly', $3, 'ILS', 'weekly', '[]', $4)`, [scheduleId, institutionId, AMOUNT.minor.toString(), one]);
    await s.ledger.post({ idempotencyKey: `t2333-fund-${institutionId}`, kind: 'deposit', postings: [{ accountId: await s.accounts.systemAccount('partner_settlement', 'ILS'), currency: 'ILS', amountMinor: 1_000_000n }, { accountId: await s.accounts.institutionAccount(institutionId, 'ILS'), currency: 'ILS', amountMinor: -1_000_000n }], metadata: { institutionId } });
    const wf = workflowId(scheduleId, DATE);
    const p = await preview(s.activities, scheduleId, DATE);
    expect(await s.activities.isApproved(wf, p.total, one, p.memberCount)).toBe(true);
    await join();
    const ask = (db: Database, by: string) => runAllowance(servicesOn(db).activities, scheduleId, DATE, by).then((r) => r.status as string, (e: unknown) => (e as Error).message);
    const requests = async () =>
      (await owner.query<{ subject: string; status: string; n: number }>(`select r.subject, r.status, (select count(distinct d.decided_by)::int from ops.approval_decision d where d.request_id = r.id and d.decision = 'approve') as n from ops.approval_request r where r.kind = 'allowance_run' and starts_with(r.subject, $1) order by r.subject`, [wf])).rows;
    const paid = async () => (await owner.query<{ m: string }>(`select t.to_party_id as m from ledger.journal j join ops.transfer t on j.idempotency_key = t.idempotency_key || ':settle' where t.idempotency_key like $1 order by 1`, [`${wf}:%`])).rows.map((x) => x.m);
    const settled = async () => {
      expect(await requests()).toEqual([{ subject: wf, status: 'approved', n: 1 }, { subject: `${wf}#2`, status: 'approved', n: 2 }]);
      expect(await paid()).toEqual([...students].sort());
    };
    return { one, two, ask, settled };
  }

  it('the second waits for the first one\'s request and completes it', async () => {
    const x = await seeded();
    const names = roundNames('t2333', 'first', 'second');
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let enter!: () => void;
    const entered = new Promise<void>((r) => (enter = r));
    let held = false;
    const first = x.ask(side(appDb, names.first, async (sql) => {
      if (held || !RUN_LOCK.test(sql)) return;
      held = true;
      enter();
      await gate;
    }), x.one);
    let second: Promise<string>;
    try {
      await Promise.race([entered, first]);
      second = x.ask(side(appDb, names.second), x.two);
      await waitForLockWait(owner, { like: "%'allowance-run:'%", waiter: names.second, holder: names.first });
    } finally {
      release();
    }
    expect(await Promise.all([first, second])).toEqual(['Awaiting second approval', 'completed']);
    await x.settled();
  });

  it('with none parked, one of the two waits for the other and the run is paid once', async () => {
    for (let i = 0; i < 5; i++) {
      const x = await seeded();
      expect((await Promise.all([x.ask(appDb, x.one), x.ask(appDb, x.two)])).sort()).toEqual(['Awaiting second approval', 'completed']);
      await x.settled();
    }
  });
});
