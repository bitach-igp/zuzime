// TST-INS-003: allowance runs show a dry-run preview, then execute as one workflow keyed
// allowance:{schedule}:{date}; a rerun on the same date makes no second payment. TST-INS-004 at
// the workflow boundary: a run over ₪5,000 waits for a second finance approver.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { AccountService } from '../../ledger/accounts.ts';
import { PostgresLedger } from '../../ledger/post.ts';
import { ApprovalService } from '../../approvals/service.ts';
import type { StepUpService } from '../../auth/step-up.ts';
import { StaticFlags } from '../../billing/capabilities.ts';
import { createTestDatabase, type TestDatabase } from '../../test-db.ts';
import { TransferService } from '../../transfers/service.ts';
import { AuditService } from '../../audit/service.ts';
import { allowanceRunHandlers } from '../allowance-runs.ts';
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
let transfers: TransferService;
let credit: InstitutionCredit;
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
  transfers = new TransferService(db);
  credit = new InstitutionCredit(db, approvals, new AuditService(db), new KybGate(new InstitutionKyb(db, approvals, new AuditService(db))));
  activities = new PostgresAllowanceActivities(db, ledger, accounts, approvals, transfers, credit, () => now);
  institutionId = uuidv7();
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [institutionId]);
  await decideKyb(db, institutionId);
  // A ₪100,000 credit line, as two admins would set it (T-0616), so these runs pay from an empty account.
  await db.query(`insert into ops.institution_credit_limit (id, institution_id, currency, limit_minor, approval_id, set_at) values ($1, $2, 'ILS', 10000000, $3, $4)`, [uuidv7(), institutionId, uuidv7(), now]);
}, 60_000);
afterAll(async () => db.close());

const stopRow = (id: string) => db.query('update org.allowance_schedule set active = false where id = $1', [id]);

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

  it.each([['ILS', 500_000n], ['USD', 125_000n]] as const)('in %s a run just below or at the value starts on one approval, and just above it waits, with nobody asked to pay before the second (T-2331)', async (currency, value) => {
    for (const [minor, second] of [[value - 1n, false], [value, false], [value + 1n, true]] as const) {
      const total = money(minor, currency);
      const id = uuidv7();
      const pay = vi.fn(async () => ({ status: 'paid' as const }));
      const start = vi.fn(async () => 0);
      const a: AllowanceActivities = {
        loadSchedule: async () => ({ institutionId, amount: total, memberFilter: [], active: true }),
        listMembers: async () => [{ memberPartyId: uuidv7() }],
        recordRun: async () => undefined,
        // The real approvals, as the activities ask them.
        isApproved: (wf, t, by, count) => activities.isApproved(wf, t, by, count),
        startRun: start,
        payMember: pay,
        recordPayment: async () => undefined,
        emitSummary: async () => undefined,
      };
      expect((await preview(a, id, '2026-11-01')).requiresSecondApproval, `${minor}`).toBe(second);
      if (second) {
        for (let ask = 0; ask < 2; ask++) await expect(run(a, id, '2026-11-01', finance1)).rejects.toMatchObject({ code: 'FORBIDDEN' });
        expect([start, pay].map((f) => f.mock.calls.length)).toEqual([0, 0]);
      }
      expect(await run(a, id, '2026-11-01', second ? finance2 : finance1), `${minor}`).toMatchObject({ status: 'completed', paid: 1, total });
      expect(pay).toHaveBeenCalledTimes(1);
    }
  });

  it('the numbers a run is asked for with are compared with the list it pays, read once, before any approval or start (T-2332)', async () => {
    const amount = money(100n, 'USD');
    const people = Array.from({ length: 3 }, () => ({ memberPartyId: uuidv7() }));
    /** The list, and the amount, grow by one reading after another. */
    const fake = (counts: number[], amounts = [amount]) => {
      const calls = { recordRun: vi.fn(async () => undefined), isApproved: vi.fn(async () => true), startRun: vi.fn(async () => 0), payMember: vi.fn(async () => ({ status: 'paid' as const })) };
      const next = <T>(xs: T[]): T => (xs.length > 1 ? xs.shift()! : xs[0]!);
      const a: AllowanceActivities = { ...calls, loadSchedule: async () => ({ institutionId, amount: next(amounts), memberFilter: [], active: true }), listMembers: async () => people.slice(0, next(counts)), recordPayment: async () => undefined, emitSummary: async () => undefined };
      return { a, calls };
    };
    const expected = (memberCount: number, minor: bigint, currency: 'USD' | 'ILS' = 'USD') => ({ memberCount, total: money(minor, currency) });
    for (const wrong of [expected(1, 200n), expected(3, 200n), expected(2, 201n), expected(2, 200n, 'ILS'), expected(0, 0n)]) {
      const { a, calls } = fake([2]);
      await expect(run(a, 's', '2026-11-01', finance1, wrong)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', extra: { reason: 'run_changed', current: { memberCount: 2, total: { minor: '200', currency: 'USD' } } } });
      expect([calls.isApproved, calls.startRun, calls.payMember].map((f) => f.mock.calls.length)).toEqual([0, 0, 0]);
      expect(calls.recordRun.mock.calls).toEqual([[expect.objectContaining({ memberCount: 2 }), 'preview']]);
    }
    // One cent apart, past what a JavaScript number tells apart.
    const large = fake([1], [money(9_007_199_254_740_993n, 'USD')]);
    await expect(run(large.a, 's', '2026-11-01', finance1, expected(1, 9_007_199_254_740_992n))).rejects.toMatchObject({ extra: { reason: 'run_changed', current: { total: { minor: '9007199254740993' } } } });
    // The list and the amount compared are the ones paid, whatever a later reading would say.
    const { a, calls } = fake([2, 3], [amount, money(999n, 'USD')]);
    expect(await run(a, 's', '2026-11-01', finance1, expected(2, 200n))).toMatchObject({ status: 'completed', paid: 2, total: money(200n, 'USD') });
    expect(calls.payMember.mock.calls.map((c) => (c as unknown[])[3])).toEqual([amount, amount]);
  });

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

describe('what an approval of a run covers (T-2333, TST-INS-004, REQ-INS-004)', () => {
  const ils = (minor: bigint) => money(minor, 'ILS');
  const previewed = async (date: string) => (await preview(activities, await schedule(20_000n, 2), date)).workflowId;
  const asks = (wf: string, minor: bigint, count: number, by = finance1) => activities.isApproved(wf, ils(minor), by, count);
  const requests = async (wf: string) => (await db.query<{ subject: string; status: string }>(`select subject, status from ops.approval_request where kind = 'allowance_run' and subject like $1 order by length(subject), subject`, [`${wf}%`])).rows.map((x) => [x.subject.slice(wf.length), x.status]);

  it('the run passes the count and the total it is about to pay', async () => {
    const seen = vi.spyOn(activities, 'isApproved');
    await run(activities, await schedule(20_000n, 3), '2026-11-20', finance1);
    expect(seen.mock.calls).toEqual([[expect.any(String), ils(60_000n), finance1, 3]]);
    seen.mockRestore();
  });

  it('a higher count alone, a higher total alone and another currency each need an approval of their own; lower ones do not', async () => {
    const wf = await previewed('2026-11-21');
    expect(await asks(wf, 40_000n, 2)).toBe(true);
    for (const [minor, count] of [[40_000n, 2], [39_999n, 2], [40_000n, 1]] as const) expect(await asks(wf, minor, count)).toBe(true);
    expect(await requests(wf)).toEqual([['', 'approved']]);
    expect(await asks(wf, 40_000n, 3)).toBe(true);
    expect(await requests(wf)).toHaveLength(2);
    expect(await asks(wf, 40_001n, 3)).toBe(true);
    expect(await requests(wf)).toHaveLength(3);
    expect(await activities.isApproved(wf, money(100n, 'USD'), finance1, 1)).toBe(true);
    expect((await requests(wf)).map((x) => x[0])).toEqual(['', '#2', '#3', '#4']);
  });

  it('the latest request is the one with the highest number, past nine', async () => {
    const wf = await previewed('2026-11-22');
    for (let i = 1; i <= 11; i++) expect(await asks(wf, BigInt(i) * 1_000n, i)).toBe(true);
    expect((await requests(wf)).at(-1)).toEqual(['#11', 'approved']);
    expect(await asks(wf, 11_000n, 11)).toBe(true);
    expect(await requests(wf)).toHaveLength(11);
    expect(await asks(wf, 600_000n, 12)).toBe(false);
  });

  it('a request whose count or amount cannot be compared covers no start: the next one is asked for, and it ends if it waits', async () => {
    const by = { partyId: finance1, role: 'finance' };
    const big = ils(900_000n);
    for (const extra of [{ amount: big }, { amount: big, payload: { memberCount: 'two' } }, { amount: big, payload: { memberCount: null } }, { payload: { memberCount: 2 } }]) {
      const wf = await previewed('2026-11-24');
      const old = await approvals.request({ kind: 'allowance_run', subject: wf, scope: institutionId, requestedBy: by, ...extra }, now);
      expect(await asks(wf, 600_000n, 2, finance2)).toBe(false);
      expect(await requests(wf)).toEqual([['', old.status === 'approved' ? 'approved' : 'expired'], ['#2', 'awaiting_second_approval']]);
      expect(await asks(wf, 600_000n, 2)).toBe(true);
    }
    // One that was turned down stays so, whatever it recorded.
    const wf = await previewed('2026-11-24');
    const old = await approvals.request({ kind: 'allowance_run', subject: wf, scope: institutionId, requestedBy: by, amount: big }, now);
    await approvals.decide(old.id, { partyId: finance2, role: 'finance' }, 'reject', now, { expectedKind: 'allowance_run' });
    expect(await asks(wf, 600_000n, 2, finance2)).toBe(false);
    expect(await requests(wf)).toEqual([['', 'rejected']]);
  });

  it('a request that was turned down stays turned down, whatever the new total', async () => {
    const wf = await previewed('2026-11-25');
    expect(await asks(wf, 600_000n, 2)).toBe(false);
    await approvals.decide((await approvals.find('allowance_run', wf))!.id, { partyId: finance2, role: 'finance' }, 'reject', now, { expectedKind: 'allowance_run' });
    for (const [minor, count] of [[700_000n, 3], [600_000n, 2], [100n, 1]] as const) expect(await asks(wf, minor, count, finance2)).toBe(false);
    expect(await requests(wf)).toEqual([['', 'rejected']]);
  });
});

describe('a stopped schedule leaves no payment open (T-2112, TST-INS-003, REQ-INS-003)', () => {
  const amount = money(20_000n, 'ILS');
  /** A run of one member that another attempt's end closed while this one still has the member to pay. */
  async function closedOver(date: string) {
    const sched = await schedule(amount.minor, 1);
    const p = await preview(activities, sched, date);
    await activities.startRun(p);
    await activities.startRun(p);
    await activities.recordRun(p, 'failed', { failures: 1 });
    const member = p.members[0]!.memberPartyId;
    const key = `${p.workflowId}:${member}`;
    return { sched, p, member, key, pay: () => activities.payMember(p.workflowId, key, member, amount, 0) };
  }
  const balances = async (member: string) => [
    await ledger.balance(await accounts.memberAccount(member, 'wallet', 'ILS'), 'ILS'),
    await ledger.balance(await accounts.institutionAccount(institutionId, 'ILS'), 'ILS'),
  ];
  const transferOf = async (key: string) => (await db.query<{ state: string; failure_code: string | null }>('select state, failure_code from ops.transfer where idempotency_key = $1', [key])).rows[0];
  const journalsOf = async (key: string) => (await db.query('select 1 from ledger.journal where idempotency_key = $1', [`${key}:settle`])).rowCount;
  const failed = { state: 'failed', failure_code: 'SCHEDULE_STOPPED' };
  /** The finance stop itself, as the handler runs it. */
  async function stop(sched: string): Promise<void> {
    const handlers = allowanceRunHandlers({ activities, credit, flags: new StaticFlags(undefined, { 'institutions.money': true }), staffOf: async () => ({ institutionId, role: 'finance' }), db, identity: { findUsers: async () => new Map() }, stepUp: {} as StepUpService, audit: new AuditService(db) });
    const r = await handlers.stopAllowanceSchedule({ method: 'POST', path: '', params: { id: institutionId, scheduleId: sched }, query: {}, headers: {}, body: undefined, principal: { partyId: finance1, roles: ['org_finance'], sessionId: 's', deviceId: 'web' }, traceId: 't', now });
    expect(r.status).toBe(200);
  }

  it('a payment that arrives after the stop is refused, its transfer failed, with no journal and no money moved', async () => {
    const x = await closedOver('2026-11-12');
    const before = await balances(x.member);
    await stop(x.sched);
    await expect(x.pay()).rejects.toMatchObject({ name: 'PaymentRejected', reason: 'schedule_stopped' });
    expect(await transferOf(x.key)).toEqual(failed);
    expect(await journalsOf(x.key)).toBe(0);
    expect(await balances(x.member)).toEqual(before);
    expect(await transfers.reportStuck(now)).toEqual([]);
    // Asked again, the answer is the same.
    await expect(x.pay()).rejects.toMatchObject({ name: 'PaymentRejected', reason: 'schedule_stopped' });
  });

  it('a transfer still submitted when the payment meets the stopped schedule ends failed', async () => {
    const x = await closedOver('2026-11-13');
    const t = await transfers.create({ idempotencyKey: x.key, kind: 'allowance', toPartyId: x.member, amount }, now);
    await transfers.apply(t.id, 'submit', now);
    await stopRow(x.sched);
    await expect(x.pay()).rejects.toMatchObject({ reason: 'schedule_stopped' });
    expect(await transferOf(x.key)).toEqual(failed);
    expect(await journalsOf(x.key)).toBe(0);
    expect(await transfers.reportStuck(now)).toEqual([]);
  });

  it('a transfer whose journal is posted is never failed by a refusal; asked again it answers paid', async () => {
    const x = await closedOver('2026-11-14');
    const real = ledger.postNoOverdraft.bind(ledger);
    const spy = vi.spyOn(ledger, 'postNoOverdraft').mockImplementationOnce(async (input, guard) => {
      await real(input, guard);
      throw new PaymentRejected('schedule_stopped');
    });
    try {
      await expect(x.pay()).rejects.toBeInstanceOf(Error);
    } finally {
      spy.mockRestore();
    }
    expect(await transferOf(x.key)).toEqual({ state: 'submitted', failure_code: null });
    expect(await x.pay()).toMatchObject({ status: 'paid' });
    expect(await transferOf(x.key)).toEqual({ state: 'settled', failure_code: null });
  });

  it('a settle that finds its transfer ended failed never answers paid', async () => {
    const x = await closedOver('2026-11-21');
    const real = ledger.postNoOverdraft.bind(ledger);
    const spy = vi.spyOn(ledger, 'postNoOverdraft').mockImplementationOnce(async (input, guard) => {
      const j = await real(input, guard);
      await transfers.apply(j.transferId!, 'fail', now, { failureCode: 'SCHEDULE_STOPPED' });
      return j;
    });
    try {
      await expect(x.pay()).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    } finally {
      spy.mockRestore();
    }
    expect(await transferOf(x.key)).toEqual(failed);
  });

  it('the stop never turns a paid row back', async () => {
    const x = await closedOver('2026-11-22');
    await activities.recordPayment(x.p.workflowId, x.member, x.key, 'paid', 1);
    await transfers.create({ idempotencyKey: x.key, kind: 'allowance', toPartyId: x.member, amount }, now);
    await stop(x.sched);
    expect((await db.query('select status from org.allowance_payment where transfer_key = $1', [x.key])).rows).toEqual([{ status: 'paid' }]);
  });

  it('a stop between the create and the submit of a payment: the payment is refused as stopped', async () => {
    const x = await closedOver('2026-11-15');
    const real = transfers.create.bind(transfers);
    const spy = vi.spyOn(transfers, 'create').mockImplementationOnce(async (...args) => {
      const t = await real(...args);
      await stop(x.sched);
      return t;
    });
    try {
      await expect(x.pay()).rejects.toMatchObject({ name: 'PaymentRejected', reason: 'schedule_stopped' });
    } finally {
      spy.mockRestore();
    }
    expect(await transferOf(x.key)).toEqual(failed);
    expect(await journalsOf(x.key)).toBe(0);
  });

  it('a stop between the journal and the settle of a payment: the stop settles it and the payment answers paid', async () => {
    const x = await closedOver('2026-11-16');
    const real = ledger.postNoOverdraft.bind(ledger);
    const spy = vi.spyOn(ledger, 'postNoOverdraft').mockImplementationOnce(async (input, guard) => {
      const j = await real(input, guard);
      await stop(x.sched);
      return j;
    });
    try {
      expect(await x.pay()).toMatchObject({ status: 'paid' });
    } finally {
      spy.mockRestore();
    }
    expect(await transferOf(x.key)).toEqual({ state: 'settled', failure_code: null });
    expect(await journalsOf(x.key)).toBe(1);
  });
});

describe('one row per run and per payment (T-2112, TST-INS-003, REQ-INS-003)', () => {
  const rowsOf = async (scheds: string[]) => ({
    runs: (await db.query('select * from org.allowance_run where schedule_id = any($1::uuid[]) order by workflow_id', [scheds])).rows,
    payments: (await db.query('select p.* from org.allowance_payment p join org.allowance_run r on r.workflow_id = p.workflow_id where r.schedule_id = any($1::uuid[]) order by p.workflow_id, p.member_party_id', [scheds])).rows,
  });
  const conflict = { code: 'IDEMPOTENCY_CONFLICT' };

  it('a workflow id or a date that belongs to another run is a conflict and changes nothing', async () => {
    const [a, b] = [await schedule(20_000n, 1), await schedule(20_000n, 1)];
    const pa = await preview(activities, a, '2026-11-17');
    const pb = await preview(activities, b, '2026-11-17');
    const before = await rowsOf([a, b]);
    for (const other of [
      { ...pa, workflowId: pb.workflowId },
      { ...pa, workflowId: workflowId(a, '2026-11-18') },
      { ...pa, workflowId: `${pa.workflowId}:again` },
      { ...pa, runDate: '2026-11-18' },
    ]) {
      for (const status of ['preview', 'running', 'completed'] as const) await expect(activities.recordRun(other, status)).rejects.toMatchObject(conflict);
    }
    expect(await rowsOf([a, b])).toEqual(before);
  });

  it('a transfer key or a member that belongs to another payment is a conflict and changes nothing', async () => {
    const sched = await schedule(20_000n, 2);
    const p = await preview(activities, sched, '2026-11-19');
    await activities.startRun(p);
    const [m1, m2] = p.members.map((m) => m.memberPartyId) as [string, string];
    const key = (m: string) => `${p.workflowId}:${m}`;
    await activities.recordPayment(p.workflowId, m1, key(m1), 'failed', 1, undefined, 'first');
    const before = await rowsOf([sched]);
    await expect(activities.recordPayment(p.workflowId, m2, key(m1), 'paid', 1)).rejects.toMatchObject(conflict);
    await expect(activities.recordPayment(p.workflowId, m1, key(m2), 'paid', 1)).rejects.toMatchObject(conflict);
    expect(await rowsOf([sched])).toEqual(before);
  });

  it('a paid row stays paid; a failed one becomes paid', async () => {
    const sched = await schedule(20_000n, 1);
    const p = await preview(activities, sched, '2026-11-20');
    await activities.startRun(p);
    const m = p.members[0]!.memberPartyId;
    const record = (status: 'paid' | 'failed' | 'pending', attempts: number, error?: string) => activities.recordPayment(p.workflowId, m, `${p.workflowId}:${m}`, status, attempts, undefined, error);
    const row = async () => (await db.query('select status, attempts, error from org.allowance_payment where workflow_id = $1', [p.workflowId])).rows;
    await record('failed', 1, 'first');
    await record('paid', 2);
    expect(await row()).toEqual([{ status: 'paid', attempts: 2, error: null }]);
    await record('failed', 3, 'late');
    await record('pending', 3);
    expect(await row()).toEqual([{ status: 'paid', attempts: 2, error: null }]);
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
