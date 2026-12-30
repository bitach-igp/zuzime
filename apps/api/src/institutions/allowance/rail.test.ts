// T-1287 (TST-INS-029, TST-INS-008): an allowance run chooses its rail once, inside the start transaction, and every start is a numbered
// attempt. The port is the MemberAccountSimulator and is never called here; `homeOf` is a stub.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { money, uuidv7, type Currency } from '@zuz/domain';
import { MemberAccountSimulator } from '@zuz/ports';
import { ApprovalService } from '../../approvals/service.ts';
import { AuditService } from '../../audit/service.ts';
import { AccountService } from '../../ledger/accounts.ts';
import { PostgresLedger } from '../../ledger/post.ts';
import { linkRef } from '../../ops/external-ref.ts';
import type * as marker from '../../ops/workflow-marker.ts';
import { putMarker } from '../../ops/workflow-marker.ts';
import { createTestDatabase, type TestDatabase } from '../../test-db.ts';
import { decideKyb } from '../../test-institution.ts';
import { TransferService } from '../../transfers/service.ts';
import { PERDIEM_ACCOUNT_REF } from '../../wallet/member-accounts.ts';
import { InstitutionCredit } from '../credit.ts';
import { InstitutionKyb } from '../kyb.ts';
import { KybGate } from '../kyb-gate.ts';
import { PostgresAllowanceActivities, type AllowanceRailOptions } from './activities.ts';
import { preview, workflowId, type Preview } from './workflow.ts';

// The attempt marker's write can be made to lose its seq once (a start that was beaten to it).
const hook = vi.hoisted(() => ({ loseNextStarted: false }));
vi.mock('../../ops/workflow-marker.ts', async (orig) => {
  const m = await orig<typeof marker>();
  return { ...m, putMarker: async (db: Parameters<typeof m.putMarker>[0], mk: Parameters<typeof m.putMarker>[1]) => (hook.loseNextStarted && mk.kind.startsWith('allowance_started:') ? ((hook.loseNextStarted = false), false) : m.putMarker(db, mk)) };
});

let db: TestDatabase;
let ledger: PostgresLedger;
let accounts: AccountService;
let transfers: TransferService;
let credit: InstitutionCredit;
let now = new Date('2026-12-08T08:00:00Z');
// A rerun inside the stale age is refused while the latest attempt is live (T-1295): these tests move the clock past it between starts.
const pastStale = (): void => {
  now = new Date(now.getTime() + 60 * 60_000);
};
const day = (d: string) => Math.floor(Date.parse(`${d}T00:00:00Z`) / 86_400_000);

let perDiemOn = true;
let moneyOn = true;
let fundingOn = false;
let hasHome = true;
let port: unknown = new MemberAccountSimulator();
const rails: AllowanceRailOptions = {
  flags: { isOn: (k: string) => (k === 'wallet.perDiem' && perDiemOn) || (k === 'institutions.money' && moneyOn) || (k === 'institutions.perDiemFunding' && fundingOn), keys: () => ['wallet.perDiem'] } as unknown as AllowanceRailOptions['flags'],
  get port() {
    return port;
  },
  provider: 'crowded',
  kyb: undefined as unknown as AllowanceRailOptions['kyb'],
  homeOf: async () => (hasHome ? 'h:chapter1' : undefined),
};
let withRails: PostgresAllowanceActivities;
let plain: PostgresAllowanceActivities;

async function setup(currency: Currency = 'USD', date = '2026-12-10', kyb = true) {
  const id = uuidv7();
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [id]);
  if (kyb) await decideKyb(db, id);
  const member = uuidv7();
  await accounts.provisionMember(member);
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [uuidv7(), id, member]);
  const scheduleId = uuidv7();
  await db.query(`insert into org.allowance_schedule (id, institution_id, name, amount_minor, currency, cadence, member_filter, created_by) values ($1, $2, 'Weekly', 2500, $3, 'weekly', $4, $5)`, [scheduleId, id, currency, JSON.stringify([member]), uuidv7()]);
  const p: Preview = { workflowId: workflowId(scheduleId, date), scheduleId, runDate: date, memberCount: 1, total: money(2500n, currency), members: [{ memberPartyId: member }], requiresSecondApproval: false };
  await withRails.recordRun(p, 'preview');
  return { id, scheduleId, member, p };
}
const markers = async (kind: string, subject: string) => (await db.query<{ seq: number; value: string }>('select seq, value from ops.workflow_marker where kind = $1 and subject_id = $2 order by seq', [kind, subject])).rows;
const statusOf = async (wf: string) => (await db.query<{ status: string }>('select status from org.allowance_run where workflow_id = $1', [wf])).rows[0]?.status;

beforeAll(async () => {
  db = await createTestDatabase();
  ledger = new PostgresLedger(db);
  accounts = new AccountService(db, ledger);
  transfers = new TransferService(db);
  const approvals = new ApprovalService(db);
  const audit = new AuditService(db);
  credit = new InstitutionCredit(db, approvals, audit, new KybGate(new InstitutionKyb(db, approvals, audit)));
  (rails as { kyb: AllowanceRailOptions['kyb'] }).kyb = new KybGate(new InstitutionKyb(db, approvals, audit));
  withRails = new PostgresAllowanceActivities(db, ledger, accounts, approvals, transfers, credit, () => now, rails);
  plain = new PostgresAllowanceActivities(db, ledger, accounts, approvals, transfers, credit, () => now);
}, 60_000);
afterAll(async () => db.close());

describe('the rail is chosen once, in the start transaction (TST-INS-029, TST-INS-008)', () => {
  it('flag on, a binding and a home: per_diem, and the run starts with zero ledger balance and credit', async () => {
    const s = await setup();
    await expect(withRails.startRun(s.p)).resolves.toBe(0);
    expect(await markers('allowance_rail', s.scheduleId)).toEqual([{ seq: day('2026-12-10'), value: 'per_diem' }]);
    expect(await statusOf(s.p.workflowId)).toBe('running');
    expect(await withRails.railOf(s.p.workflowId)).toBe('per_diem');
  });

  it('flag off, no binding, no home, or no options at all: ledger, and a zero-headroom institution is refused INSUFFICIENT_FUNDS as today', async () => {
    perDiemOn = false;
    let s = await setup();
    await expect(withRails.startRun(s.p)).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
    expect(await markers('allowance_rail', s.scheduleId)).toEqual([]);
    expect(await withRails.railFor(s.p)).toBe('ledger');
    perDiemOn = true;
    port = {};
    s = await setup();
    expect(await withRails.railFor(s.p)).toBe('ledger');
    await expect(withRails.startRun(s.p)).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
    port = new MemberAccountSimulator();
    hasHome = false;
    s = await setup();
    expect(await withRails.railFor(s.p)).toBe('ledger');
    await expect(withRails.startRun(s.p)).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
    hasHome = true;
    s = await setup();
    expect(await plain.railFor(s.p)).toBe('ledger');
    await expect(plain.startRun(s.p)).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
  });

  it('the ledger rail is unchanged when wallet.perDiem is off: a funded institution starts, the marker says ledger, the headroom check runs', async () => {
    perDiemOn = false;
    const s = await setup();
    const master = await accounts.institutionAccount(s.id, 'USD');
    const partner = await accounts.systemAccount('partner_settlement', 'USD');
    await ledger.post({ idempotencyKey: `fund-${s.id}`, kind: 'deposit', postings: [{ accountId: partner, currency: 'USD', amountMinor: 2500n }, { accountId: master, currency: 'USD', amountMinor: -2500n }], metadata: { institutionId: s.id } });
    await expect(withRails.startRun(s.p)).resolves.toBe(0);
    expect(await markers('allowance_rail', s.scheduleId)).toEqual([{ seq: day('2026-12-10'), value: 'ledger' }]);
    perDiemOn = true;
  });

  it('railFor before a start answers the would-be rail and writes nothing; railOf and latestAttempt answer undefined', async () => {
    const s = await setup();
    expect(await withRails.railFor(s.p)).toBe('per_diem');
    expect(await markers('allowance_rail', s.scheduleId)).toEqual([]);
    expect(await withRails.railOf(s.p.workflowId)).toBeUndefined();
    expect(await withRails.latestAttempt(s.p.workflowId)).toBeUndefined();
    expect(await withRails.railOf('allowance:nope:2026-01-01')).toBeUndefined();
  });

  it('a rerun after the flag flips, either way, keeps the stored rail', async () => {
    const s = await setup();
    await withRails.startRun(s.p);
    pastStale();
    perDiemOn = false;
    expect(await withRails.railFor(s.p)).toBe('per_diem');
    await expect(withRails.startRun(s.p)).resolves.toBe(1); // still no headroom check: the stored rail is per_diem
    expect(await withRails.railOf(s.p.workflowId)).toBe('per_diem');
    perDiemOn = true;
    const l = await setup('USD', '2026-12-11');
    perDiemOn = false;
    const master = await accounts.institutionAccount(l.id, 'USD');
    const partner = await accounts.systemAccount('partner_settlement', 'USD');
    await ledger.post({ idempotencyKey: `fund-${l.id}`, kind: 'deposit', postings: [{ accountId: partner, currency: 'USD', amountMinor: 5000n }, { accountId: master, currency: 'USD', amountMinor: -5000n }], metadata: { institutionId: l.id } });
    await withRails.startRun(l.p);
    perDiemOn = true;
    expect(await withRails.railFor(l.p)).toBe('ledger');
    await withRails.startRun(l.p);
    expect(await withRails.railOf(l.p.workflowId)).toBe('ledger');
  });

  it('an ILS schedule on the per-diem rail: 422, no marker, run not running, no payment', async () => {
    const s = await setup('ILS');
    await expect(withRails.startRun(s.p)).rejects.toMatchObject({ code: 'VALIDATION_FAILED', message: 'per-diem allowances are in USD' });
    expect(await markers('allowance_rail', s.scheduleId)).toEqual([]);
    expect(await markers('allowance_started:2026-12-10', s.scheduleId)).toEqual([]);
    expect(await statusOf(s.p.workflowId)).toBe('preview');
    const pays = await db.query('select 1 from org.allowance_payment where workflow_id = $1', [s.p.workflowId]);
    expect(pays.rowCount).toBe(0);
  });

  it('the per-diem rail keeps the allowances KYB gate: no approved decision is refused with no marker and nobody paid', async () => {
    const s = await setup('USD', '2026-12-10', false);
    expect(await withRails.railFor(s.p)).toBe('per_diem');
    await expect(withRails.startRun(s.p)).rejects.toMatchObject({ code: 'FEATURE_OFF' });
    expect(await markers('allowance_rail', s.scheduleId)).toEqual([]);
    expect(await markers('allowance_started:2026-12-10', s.scheduleId)).toEqual([]);
    expect(await statusOf(s.p.workflowId)).toBe('preview');
    expect((await db.query('select 1 from org.allowance_payment where workflow_id = $1', [s.p.workflowId])).rowCount).toBe(0);
  });

  it('a rerun after KYB is closed is refused although the stored rail is per_diem', async () => {
    const s = await setup();
    await withRails.startRun(s.p);
    pastStale();
    await decideKyb(db, s.id, 'rejected');
    await expect(withRails.startRun(s.p)).rejects.toMatchObject({ code: 'FEATURE_OFF' });
    expect(await withRails.railOf(s.p.workflowId)).toBe('per_diem');
    expect(await withRails.latestAttempt(s.p.workflowId)).toBe(0);
  });

  it('a startRun that rolls back after the markers leaves no marker and no running row', async () => {
    const s = await setup();
    const spy = vi.spyOn(withRails as unknown as { writeRun: () => Promise<void> }, 'writeRun').mockRejectedValueOnce(new Error('boom'));
    await expect(withRails.startRun(s.p)).rejects.toThrow('boom');
    spy.mockRestore();
    expect(await markers('allowance_rail', s.scheduleId)).toEqual([]);
    expect(await markers('allowance_started:2026-12-10', s.scheduleId)).toEqual([]);
    expect(await statusOf(s.p.workflowId)).toBe('preview');
    await expect(withRails.startRun(s.p)).resolves.toBe(0);
  });
});

describe('the ledger rail never starts on institutions.perDiemFunding alone (T-2305, TST-INS-029)', () => {
  const fund = async (id: string) =>
    ledger.post({ idempotencyKey: `fund-${id}`, kind: 'deposit', postings: [{ accountId: await accounts.systemAccount('partner_settlement', 'USD'), currency: 'USD', amountMinor: 5000n }, { accountId: await accounts.institutionAccount(id, 'USD'), currency: 'USD', amountMinor: -5000n }], metadata: { institutionId: id } });
  afterEach(() => {
    [perDiemOn, hasHome, moneyOn, fundingOn] = [true, true, true, false];
  });

  it('a funded institution whose home went away: refused under the lock with the new flag alone, and for a request let in by it whatever the flags are now; no marker and no running row', async () => {
    const s = await setup();
    await fund(s.id);
    hasHome = false;
    // The new flag alone; then a request it let in, after it went off, and after institutions.money came on.
    for (const [money_, funding, acts] of [[false, true, withRails], [false, false, withRails.forRun(s.scheduleId, '2026-12-10', true)], [true, false, withRails.forRun(s.scheduleId, '2026-12-10', true)]] as const) {
      [moneyOn, fundingOn] = [money_, funding];
      await expect(acts.startRun(s.p)).rejects.toMatchObject({ code: 'FEATURE_OFF' });
      expect(await markers('allowance_rail', s.scheduleId)).toEqual([]);
      expect(await markers('allowance_started:2026-12-10', s.scheduleId)).toEqual([]);
      expect(await statusOf(s.p.workflowId)).toBe('preview');
    }
    moneyOn = true;
    await expect(withRails.startRun(s.p)).resolves.toBe(0);
    expect(await withRails.railOf(s.p.workflowId)).toBe('ledger');
  });

  it('the flags are read through the transaction of the start', async () => {
    const s = await setup();
    await fund(s.id);
    hasHome = false;
    fundingOn = true;
    const spy = vi.spyOn(rails.flags, 'isOn');
    await withRails.startRun(s.p);
    const reads = spy.mock.calls.filter(([k]) => k.startsWith('institutions.'));
    spy.mockRestore();
    expect(reads.map(([k]) => k)).toEqual(['institutions.perDiemFunding', 'institutions.money']);
    for (const [, context] of reads) expect(context?.db !== undefined && context.db !== db).toBe(true);
  });

  it('a run that started on the ledger pays its member with every flag off, and one on the per-diem rail starts again with both off', async () => {
    const l = await setup();
    await fund(l.id);
    hasHome = false;
    const attempt = await withRails.startRun(l.p);
    [perDiemOn, moneyOn, hasHome] = [false, false, true];
    await expect(withRails.payMember(l.p.workflowId, `${l.p.workflowId}:${l.member}`, l.member, money(2500n, 'USD'), attempt)).resolves.toMatchObject({ status: 'paid', journalId: expect.any(String) });
    perDiemOn = true;
    const s = await setup();
    await withRails.startRun(s.p);
    pastStale();
    await expect(withRails.startRun(s.p)).resolves.toBe(1);
    expect(await withRails.railOf(s.p.workflowId)).toBe('per_diem');
  });
});

describe('every start is a numbered attempt (TST-INS-029)', () => {
  it('two starts write seqs 0 and 1, return them, and latestAttempt answers 1; the value is the start time in ms', async () => {
    const s = await setup();
    const first = now.getTime();
    expect(await withRails.startRun(s.p)).toBe(0);
    pastStale();
    expect(await withRails.startRun(s.p)).toBe(1);
    expect(await markers('allowance_started:2026-12-10', s.scheduleId)).toEqual([
      { seq: 0, value: String(first) },
      { seq: 1, value: String(now.getTime()) },
    ]);
    expect(await withRails.latestAttempt(s.p.workflowId)).toBe(1);
  });

  it('two concurrent starts of the same date do not get the same seq: one is written, the other is refused as in progress (T-1295)', async () => {
    const s = await setup();
    const results = await Promise.allSettled([withRails.startRun(s.p), withRails.startRun(s.p)]);
    expect(results.filter((r) => r.status === 'fulfilled').map((r) => (r as PromiseFulfilledResult<number>).value)).toEqual([0]);
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({ reason: { code: 'IDEMPOTENCY_CONFLICT' } });
    expect((await markers('allowance_started:2026-12-10', s.scheduleId)).map((m) => m.seq)).toEqual([0]);
  });

  it('a start that loses its seq answers IDEMPOTENCY_CONFLICT and starts nothing', async () => {
    const s = await setup();
    hook.loseNextStarted = true;
    await expect(withRails.startRun(s.p)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await statusOf(s.p.workflowId)).toBe('preview');
    expect(await markers('allowance_rail', s.scheduleId)).toEqual([]);
  });

  it('another date of the same schedule counts its own attempts', async () => {
    const a = await setup('USD', '2026-12-12');
    await withRails.startRun(a.p);
    const p2: Preview = { ...a.p, workflowId: workflowId(a.scheduleId, '2026-12-19'), runDate: '2026-12-19' };
    await withRails.recordRun(p2, 'preview');
    expect(await withRails.startRun(p2)).toBe(0);
    expect(await withRails.latestAttempt(a.p.workflowId)).toBe(0);
  });
});

describe('the ledger rail meets a payment already started at the bank (TST-INS-029)', () => {
  it('a transfer under its key with a pda1: note is PaymentRejected(rail_conflict), with no journal', async () => {
    const s = await setup();
    const key = `${s.p.workflowId}:${s.member}`;
    await transfers.create({ idempotencyKey: key, kind: 'allowance', toPartyId: s.member, amount: money(2500n, 'USD'), note: `pda1:${uuidv7()}:h=0123456789abcdef` }, now);
    await expect(plain.payMember(s.p.workflowId, key, s.member, money(2500n, 'USD'))).rejects.toMatchObject({ name: 'PaymentRejected', reason: 'rail_conflict' });
    const j = await db.query('select 1 from ledger.journal where idempotency_key = $1', [`${key}:settle`]);
    expect(j.rowCount).toBe(0);
  });
});

describe('who the ledger rail pays is unchanged (T-2304, TST-INS-029, TST-INS-003)', () => {
  /** An institution with one member per status, each verified and active one holding a per-diem account, and a schedule over everyone. */
  async function roster() {
    const s = await setup();
    await db.query('delete from org.member where institution_id = $1', [s.id]);
    await db.query(`update org.allowance_schedule set member_filter = '[]' where id = $1`, [s.scheduleId]);
    const party: Record<string, string> = {};
    for (const status of ['invited', 'verified', 'active', 'removed']) {
      party[status] = uuidv7();
      const enrolment = uuidv7();
      await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, $4)`, [enrolment, s.id, party[status], status]);
      await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolment, provider: 'crowded', externalId: `acct-${enrolment}` });
    }
    return { ...s, party };
  }

  it('flag off, no home, no binding or no options: active members only, whoever holds an account; on the per-diem rail the verified one too', async () => {
    const s = await roster();
    const only = [{ memberPartyId: s.party['active'] }];
    const both = [s.party['active'], s.party['verified']].sort().map((memberPartyId) => ({ memberPartyId }));
    expect(await withRails.listMembers(s.id, [])).toEqual(both);
    expect(await withRails.listMembers(s.id, [s.party['verified']!])).toEqual([{ memberPartyId: s.party['verified'] }]);
    expect(await plain.listMembers(s.id, [])).toEqual(only);
    expect(await plain.payableCounts(s.id, [[], [s.party['verified']!]])).toEqual({ rail: 'ledger', counts: [1, 0] });
    expect(await withRails.payableCounts(s.id, [[], [s.party['verified']!]])).toEqual({ rail: 'per_diem', counts: [2, 1] });
    perDiemOn = false;
    expect(await withRails.listMembers(s.id, [])).toEqual(only);
    perDiemOn = true;
    hasHome = false;
    expect(await withRails.listMembers(s.id, [])).toEqual(only);
    hasHome = true;
    port = {};
    expect(await withRails.listMembers(s.id, [])).toEqual(only);
    port = new MemberAccountSimulator();
  });

  it('a date that ran on the ledger lists active members only after the flag turns on', async () => {
    const s = await roster();
    await putMarker(db, { kind: 'allowance_rail', subjectId: s.scheduleId, seq: day('2026-12-10'), value: 'ledger' });
    expect(await withRails.forRun(s.scheduleId, '2026-12-10').listMembers(s.id, [])).toEqual([{ memberPartyId: s.party['active'] }]);
  });

  it('a list made for the per-diem rail never starts on the ledger: the rail turned between the two, so it is refused with no marker', async () => {
    const s = await roster();
    const master = await accounts.institutionAccount(s.id, 'USD');
    const partner = await accounts.systemAccount('partner_settlement', 'USD');
    await ledger.post({ idempotencyKey: `fund-${s.id}`, kind: 'deposit', postings: [{ accountId: partner, currency: 'USD', amountMinor: 9000n }, { accountId: master, currency: 'USD', amountMinor: -9000n }], metadata: { institutionId: s.id } });
    const p = await preview(withRails, s.scheduleId, '2026-12-10');
    expect(p.memberCount).toBe(2);
    perDiemOn = false;
    await expect(withRails.startRun(p)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await markers('allowance_rail', s.scheduleId)).toEqual([]);
    await expect(withRails.startRun(await preview(withRails, s.scheduleId, '2026-12-10'))).resolves.toBe(0);
    perDiemOn = true;
  });
});
