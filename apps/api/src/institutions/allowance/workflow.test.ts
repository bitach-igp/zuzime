// TST-INS-003: allowance runs show a dry-run preview, then execute as one workflow keyed
// allowance:{schedule}:{date}; a rerun on the same date makes no second payment. TST-INS-004 at
// the workflow boundary: a run over ₪5,000 waits for a second finance approver.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { AccountService } from '../../ledger/accounts.ts';
import { PostgresLedger } from '../../ledger/post.ts';
import { ApprovalService } from '../../approvals/service.ts';
import { createTestDatabase, type TestDatabase } from '../../test-db.ts';
import { TransferService } from '../../transfers/service.ts';
import { AuditService } from '../../audit/service.ts';
import { InstitutionCredit } from '../credit.ts';
import { InstitutionKyb } from '../kyb.ts';
import { KybGate } from '../kyb-gate.ts';
import { decideKyb } from '../../test-institution.ts';
import { PostgresAllowanceActivities } from './activities.ts';
import { MAX_PARALLEL, PaymentRejected, preview, run, workflowId, type AllowanceActivities, type RunSummary } from './workflow.ts';

let db: TestDatabase;
let ledger: PostgresLedger;
let accounts: AccountService;
let approvals: ApprovalService;
let activities: PostgresAllowanceActivities;
let institutionId: string;
const finance1 = uuidv7();
const finance2 = uuidv7();
const now = new Date('2026-11-01T08:00:00Z');

/** A schedule scoped (member_filter) to freshly created members, so tests do not pay each other's students. */
async function schedule(amountMinor: bigint, memberCount: number): Promise<string> {
  const id = uuidv7();
  const parties: string[] = [];
  for (let i = 0; i < memberCount; i++) {
    const party = uuidv7();
    parties.push(party);
    await accounts.provisionMember(party);
    await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, $3, $4, 'active')`, [uuidv7(), institutionId, `Student ${i}`, party]);
  }
  await db.query(`insert into org.allowance_schedule (id, institution_id, name, amount_minor, currency, cadence, member_filter, created_by) values ($1, $2, 'Weekly', $3, 'ILS', 'weekly', $4, $5)`, [id, institutionId, amountMinor.toString(), JSON.stringify(parties), finance1]);
  return id;
}

beforeAll(async () => {
  db = await createTestDatabase();
  ledger = new PostgresLedger(db);
  accounts = new AccountService(db, ledger);
  approvals = new ApprovalService(db);
  activities = new PostgresAllowanceActivities(db, ledger, accounts, approvals, new TransferService(db), new InstitutionCredit(db, approvals, new AuditService(db), new KybGate(new InstitutionKyb(db, approvals, new AuditService(db)))), () => now);
  institutionId = uuidv7();
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [institutionId]);
  await decideKyb(db, institutionId);
  // A ₪100,000 credit line, as two admins would set it (T-0616), so these runs pay from an empty account.
  await db.query(`insert into ops.institution_credit_limit (id, institution_id, currency, limit_minor, approval_id, set_at) values ($1, $2, 'ILS', 10000000, $3, $4)`, [uuidv7(), institutionId, uuidv7(), now]);
}, 60_000);
afterAll(async () => db.close());

describe('allowance workflow (REQ-INS-003)', () => {
  it('dry run previews members and total without moving money', async () => {
    const sched = await schedule(20_000n, 3);
    const p = await preview(activities, sched, '2026-11-01');
    expect(p).toMatchObject({ workflowId: workflowId(sched, '2026-11-01'), memberCount: 3, total: money(60_000n, 'ILS'), requiresSecondApproval: false });
    expect((await db.query(`select status from org.allowance_run where workflow_id = $1`, [p.workflowId])).rows[0]).toEqual({ status: 'preview' });
    expect((await db.query(`select count(*)::int as n from ledger.journal where kind = 'allowance'`)).rows[0]).toEqual({ n: 0 });
  });

  it('executes once per date: each payment is an allowance transfer, and a rerun pays nobody twice (T-0607)', async () => {
    const sched = await schedule(20_000n, 3);
    const first = await run(activities, sched, '2026-11-02', finance1);
    expect(first).toMatchObject({ status: 'completed', paid: 3, failures: 0, total: money(60_000n, 'ILS') });
    const journalsBefore = (await db.query<{ n: number }>(`select count(*)::int as n from ledger.journal where kind = 'allowance'`)).rows[0]!.n;
    const second = await run(activities, sched, '2026-11-02', finance1);
    expect(second.paid).toBe(3);
    expect((await db.query<{ n: number }>(`select count(*)::int as n from ledger.journal where kind = 'allowance'`)).rows[0]!.n).toBe(journalsBefore);
    // The run paid out of this institution's own account (T-0613): ₪600 out, so it holds −₪600.
    const master = await accounts.institutionAccount(institutionId, 'ILS');
    expect(await ledger.balance(master, 'ILS')).toBe(60_000n);
    expect(await accounts.institutionBalance(institutionId, 'ILS')).toEqual(money(-60_000n, 'ILS'));
    expect(await ledger.balance(await accounts.systemAccount('institution_master', 'ILS'), 'ILS')).toBe(0n);
    // Each payment is an ops.transfer of kind allowance keyed by the run and the member, settled by its journal.
    const wf = workflowId(sched, '2026-11-02');
    const transfers = await db.query<{ state: string; n: number }>(`select state, count(*)::int as n from ops.transfer where kind = 'allowance' and idempotency_key like $1 group by state`, [`${wf}:%`]);
    expect(transfers.rows).toEqual([{ state: 'settled', n: 3 }]);
    const unlinked = await db.query(`select 1 from ops.transfer t where t.kind = 'allowance' and t.idempotency_key like $1 and not exists (select 1 from ledger.journal j where j.id = t.journal_id and j.transfer_id = t.id)`, [`${wf}:%`]);
    expect(unlinked.rowCount).toBe(0);
    // One completion event for the run, through the outbox, addressed to the institution.
    const events = await db.query<{ payload: Record<string, string> }>(`select payload from ops.outbox where type = 'allowance.run.completed' and payload->>'workflowId' = $1`, [wf]);
    expect(events.rows).toEqual([{ payload: expect.objectContaining({ institutionId, workflowId: wf, status: 'completed', paid: '3', failures: '0' }) }]);
    expect((await db.query(`select status from org.allowance_payment where workflow_id = $1`, [workflowId(sched, '2026-11-02')])).rows).toEqual([{ status: 'paid' }, { status: 'paid' }, { status: 'paid' }]);
  });

  it('over ₪5,000 the run waits for a second finance approver (REQ-INS-004), then completes', async () => {
    const sched = await schedule(300_000n, 2); // ₪6,000
    await expect(run(activities, sched, '2026-11-03', finance1)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const wf = workflowId(sched, '2026-11-03');
    expect((await db.query(`select status from org.allowance_run where workflow_id = $1`, [wf])).rows[0]).toEqual({ status: 'awaiting_second_approval' });
    // The requester asking again is not a second approver.
    await expect(run(activities, sched, '2026-11-03', finance1)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect((await approvals.find('allowance_run', wf))!.status).toBe('awaiting_second_approval');
    // A different finance member running the same request is (T-0607).
    const done = await run(activities, sched, '2026-11-03', finance2);
    expect(done.status).toBe('completed');
    expect(done.paid).toBe(2);
  });

  const stopRow = (id: string) => db.query('update org.allowance_schedule set active = false where id = $1', [id]);
  const paidRows = async (wf: string) => ({
    payments: (await db.query('select 1 from org.allowance_payment where workflow_id = $1', [wf])).rowCount,
    transfers: (await db.query('select 1 from ops.transfer where idempotency_key like $1', [`${wf}:%`])).rowCount,
  });

  it('a start whose schedule was stopped after the preview is refused before any payment row is written (T-1811)', async () => {
    const sched = await schedule(20_000n, 2);
    const wf = workflowId(sched, '2026-11-05');
    // The stop lands between the run's preview and its start.
    const late: AllowanceActivities = new Proxy(activities, {
      get: (t, k) => {
        if (k === 'isApproved') return async (...a: Parameters<AllowanceActivities['isApproved']>) => (await stopRow(sched), t.isApproved(...a));
        const v = Reflect.get(t, k) as unknown;
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
      },
    });
    await expect(run(late, sched, '2026-11-05', finance1)).rejects.toMatchObject({ code: 'VALIDATION_FAILED', message: 'Schedule is not active' });
    expect(await paidRows(wf)).toEqual({ payments: 0, transfers: 0 });
    expect((await db.query('select status from org.allowance_run where workflow_id = $1', [wf])).rows).toEqual([{ status: 'preview' }]);
    expect((await db.query('select 1 from ops.workflow_marker where subject_id = $1', [sched])).rowCount).toBe(0);
  });

  it('a payment of a schedule that is stopped is refused for good and posts no journal; one already settled still answers paid (T-1811)', async () => {
    const sched = await schedule(20_000n, 2);
    const p = await preview(activities, sched, '2026-11-06');
    await activities.startRun(p);
    const [first, second] = p.members.map((m) => m.memberPartyId) as [string, string];
    const pay = (m: string) => activities.payMember(p.workflowId, `${p.workflowId}:${m}`, m, money(20_000n, 'ILS'));
    const paid = await pay(first);
    expect(paid).toMatchObject({ status: 'paid' });
    await stopRow(sched);
    const journals = async () => (await db.query('select 1 from ledger.journal')).rowCount;
    const before = await journals();
    const refused = await pay(second).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(PaymentRejected);
    expect(refused).toMatchObject({ reason: 'schedule_stopped' });
    expect(await pay(first)).toEqual(paid);
    expect(await journals()).toBe(before);
  });

  it('a run that is running stays running when the same run is asked for again without its second approval (T-1811)', async () => {
    const sched = await schedule(300_000n, 2);
    const p = await preview(activities, sched, '2026-11-07');
    const status = async () => (await db.query<{ status: string }>('select status from org.allowance_run where workflow_id = $1', [p.workflowId])).rows[0]!.status;
    await activities.recordRun(p, 'awaiting_second_approval');
    expect(await status()).toBe('awaiting_second_approval');
    await activities.startRun(p);
    await activities.recordRun(p, 'awaiting_second_approval');
    expect(await status()).toBe('running');
  });

  it('a failing child is retried 3× then reported; the others still get paid; parallelism is capped at 20', async () => {
    const members = Array.from({ length: 45 }, () => ({ memberPartyId: uuidv7() }));
    let inFlight = 0;
    let peak = 0;
    const attempts = new Map<string, number>();
    const fake: AllowanceActivities = {
      loadSchedule: async () => ({ institutionId: 'org', amount: money(100n, 'ILS'), memberFilter: [], active: true }),
      listMembers: async () => members,
      recordRun: async () => undefined,
      isApproved: async () => true,
      startRun: async () => 0,
      payMember: async (_wf, _key, memberPartyId) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        attempts.set(memberPartyId, (attempts.get(memberPartyId) ?? 0) + 1);
        await new Promise((r) => setTimeout(r, 1));
        inFlight -= 1;
        if (memberPartyId === members[7]!.memberPartyId) throw new Error('processor timeout');
        return { status: 'paid', journalId: 'j' };
      },
      recordPayment: async () => undefined,
      emitSummary: async () => undefined,
    };
    const summary = await run(fake, 's', '2026-11-04', 'f');
    expect(summary).toMatchObject({ status: 'failed', paid: 44, failures: 1, total: money(4_400n, 'ILS') });
    expect(attempts.get(members[7]!.memberPartyId)).toBe(3);
    expect(peak).toBeLessThanOrEqual(MAX_PARALLEL);
    expect(peak).toBeGreaterThan(1);
  });
});

/** An in-memory ledger of what the workflow records, for the pending and rejected paths (T-1286). */
function memory(memberCount: number, payMember: AllowanceActivities['payMember']) {
  const members = Array.from({ length: memberCount }, () => ({ memberPartyId: uuidv7() }));
  const payments = new Map<string, { status: string; attempts: number; journalId: string | undefined; error: string | undefined }>();
  const runStatuses: string[] = [];
  const emitted = new Map<string, RunSummary>();
  let emitCalls = 0;
  const fake: AllowanceActivities = {
    loadSchedule: async () => ({ institutionId: 'org', amount: money(100n, 'USD'), memberFilter: [], active: true }),
    listMembers: async () => members,
    recordRun: async (_p, status) => {
      runStatuses.push(status);
    },
    isApproved: async () => true,
    startRun: async () => 0,
    payMember,
    recordPayment: async (_wf, memberPartyId, _key, status, attempts, journalId, error) => {
      payments.set(memberPartyId, { status, attempts, journalId, error });
    },
    // The real activity checks the outbox: one event per run, however often it is asked.
    emitSummary: async (s) => {
      emitCalls += 1;
      if (!emitted.has(s.workflowId)) emitted.set(s.workflowId, s);
    },
  };
  return { fake, members, payments, runStatuses, emitted, emitCalls: () => emitCalls };
}

describe('allowance workflow: pending and finally rejected payments (T-1286, REQ-INS-029)', () => {
  it('a pending payment keeps the run running with no summary; the rerun that pays it completes and emits once', async () => {
    let pendingMember = '';
    let bankAnswer: 'pending' | 'paid' = 'pending';
    const m = memory(3, async (_wf, _key, memberPartyId) => {
      if (memberPartyId === pendingMember && bankAnswer === 'pending') return { status: 'pending' };
      return { status: 'paid', journalId: `j-${memberPartyId}` };
    });
    pendingMember = m.members[1]!.memberPartyId;
    const first = await run(m.fake, 's', '2026-12-10', 'f');
    expect(first).toMatchObject({ status: 'running', pending: 1, paid: 2, failures: 0, total: money(200n, 'USD') });
    expect(m.payments.get(pendingMember)).toMatchObject({ status: 'pending', attempts: 1 });
    expect([...m.payments.values()].filter((p) => p.status === 'paid')).toHaveLength(2);
    expect(m.runStatuses.at(-1)).toBe('running');
    expect(m.runStatuses).not.toContain('completed');
    expect(m.emitCalls()).toBe(0);
    // Asked again while the bank still says pending: still running, still no event.
    expect(await run(m.fake, 's', '2026-12-10', 'f')).toMatchObject({ status: 'running', pending: 1 });
    expect(m.emitCalls()).toBe(0);
    bankAnswer = 'paid';
    const second = await run(m.fake, 's', '2026-12-10', 'f');
    expect(second).toMatchObject({ status: 'completed', pending: 0, paid: 3, failures: 0, total: money(300n, 'USD') });
    expect(m.runStatuses.at(-1)).toBe('completed');
    // Replays after completion keep the single event.
    await run(m.fake, 's', '2026-12-10', 'f');
    expect(m.emitted.size).toBe(1);
    expect(m.emitted.get(workflowId('s', '2026-12-10'))).toMatchObject({ status: 'completed' });
  });

  it('a pending payment is not retried inside the run', async () => {
    const calls = new Map<string, number>();
    const m = memory(2, async (_wf, _key, memberPartyId) => {
      calls.set(memberPartyId, (calls.get(memberPartyId) ?? 0) + 1);
      return { status: 'pending' };
    });
    const r = await run(m.fake, 's', '2026-12-11', 'f');
    expect(r).toMatchObject({ status: 'running', pending: 2, paid: 0 });
    expect([...calls.values()]).toEqual([1, 1]);
  });

  it('a finally rejected payment is attempted once, recorded failed with its reason, and the run fails', async () => {
    const attempts = new Map<string, number>();
    let rejected = '';
    const m = memory(3, async (_wf, _key, memberPartyId) => {
      attempts.set(memberPartyId, (attempts.get(memberPartyId) ?? 0) + 1);
      if (memberPartyId === rejected) throw new PaymentRejected('INSUFFICIENT_FUNDS');
      return { status: 'paid', journalId: 'j' };
    });
    rejected = m.members[0]!.memberPartyId;
    const r = await run(m.fake, 's', '2026-12-12', 'f');
    expect(r).toMatchObject({ status: 'failed', pending: 0, paid: 2, failures: 1 });
    expect(attempts.get(rejected)).toBe(1);
    expect(m.payments.get(rejected)).toMatchObject({ status: 'failed', attempts: 1, error: 'INSUFFICIENT_FUNDS' });
    expect(m.emitted.size).toBe(1);
    expect(m.emitted.get(workflowId('s', '2026-12-12'))).toMatchObject({ status: 'failed' });
  });

  it('a rejection with another payment pending leaves the run running and emits nothing', async () => {
    const m = memory(2, async (_wf, _key, memberPartyId) => {
      if (memberPartyId === m.members[0]!.memberPartyId) throw new PaymentRejected('ACCOUNT_CLOSED');
      return { status: 'pending' };
    });
    const r = await run(m.fake, 's', '2026-12-13', 'f');
    expect(r).toMatchObject({ status: 'running', pending: 1, failures: 1 });
    expect(m.runStatuses).not.toContain('failed');
    expect(m.emitCalls()).toBe(0);
  });

  it('a rerun that is rejected again makes exactly one attempt and stays failed', async () => {
    let calls = 0;
    const m = memory(1, async () => {
      calls += 1;
      throw new PaymentRejected('ACCOUNT_CLOSED');
    });
    expect(await run(m.fake, 's', '2026-12-16', 'f')).toMatchObject({ status: 'failed', failures: 1 });
    expect(calls).toBe(1);
    const again = await run(m.fake, 's', '2026-12-16', 'f');
    expect(calls).toBe(2); // one attempt for the rerun, never three
    expect(again).toMatchObject({ status: 'failed', failures: 1 });
    expect([...m.payments.values()][0]).toMatchObject({ status: 'failed', attempts: 1, error: 'ACCOUNT_CLOSED' });
  });

  it('the end of a run with a pending payment is written through recordRun(p, running, { failures })', async () => {
    const m = memory(2, async (_wf, _key, memberPartyId) => (memberPartyId === m.members[0]!.memberPartyId ? { status: 'pending' } : { status: 'paid' }));
    const calls: { status: string; extra: unknown }[] = [];
    const base = m.fake.recordRun;
    m.fake.recordRun = async (p, status, extra) => {
      calls.push({ status, extra });
      await base(p, status, extra);
    };
    await run(m.fake, 's', '2026-12-17', 'f');
    // preview, startRun's own write is separate (startRun is a no-op here), then the end.
    expect(calls.at(-1)).toEqual({ status: 'running', extra: { failures: 0, attempt: 0 } });
  });

  it('a plain throw is still retried three times', async () => {
    let calls = 0;
    const m = memory(1, async () => {
      calls += 1;
      throw new Error('processor timeout');
    });
    const r = await run(m.fake, 's', '2026-12-14', 'f');
    expect(calls).toBe(3);
    expect(r).toMatchObject({ status: 'failed', failures: 1 });
    expect([...m.payments.values()][0]).toMatchObject({ status: 'failed', attempts: 3, error: 'processor timeout' });
  });

  it('PaymentRejected with an empty reason is still recorded failed and fails the run', async () => {
    const m = memory(2, async (_wf, _key, memberPartyId) => {
      if (memberPartyId === m.members[0]!.memberPartyId) throw new PaymentRejected('');
      return { status: 'paid' };
    });
    const r = await run(m.fake, 's', '2026-12-18', 'f');
    expect(r).toMatchObject({ status: 'failed', paid: 1, failures: 1 });
    expect(m.payments.get(m.members[0]!.memberPartyId)).toMatchObject({ status: 'failed', attempts: 1, error: 'rejected' });
  });

  it('a plain throw with an empty message three times is recorded failed', async () => {
    let calls = 0;
    const m = memory(1, async () => {
      calls += 1;
      throw new Error('');
    });
    const r = await run(m.fake, 's', '2026-12-19', 'f');
    expect(calls).toBe(3);
    expect(r).toMatchObject({ status: 'failed', paid: 0, failures: 1 });
    expect([...m.payments.values()][0]).toMatchObject({ status: 'failed', attempts: 3, error: 'error' });
  });

  it('a paid answer with no journal is recorded paid with a null journal', async () => {
    const m = memory(1, async () => ({ status: 'paid' }));
    const r = await run(m.fake, 's', '2026-12-15', 'f');
    expect(r).toMatchObject({ status: 'completed', paid: 1 });
    expect([...m.payments.values()][0]).toMatchObject({ status: 'paid', journalId: undefined });
  });
});
