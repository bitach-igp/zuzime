// TST-INS-004: payouts and allowance schedules over ₪5,000 need approval by a second finance-role
// user (given one approver, status awaiting_second_approval). TST-ADM-002: flipping a money flag
// or provider binding needs two distinct admins (given one approval, the flag is unchanged).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { DomainError, money, uuidv7 } from '@zuz/domain';
import { SIM_OTP_CODE, SimPasskeyDevice } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp } from '../app.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import type { Database, SqlClient } from '../db.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { decideKyb } from '../test-institution.ts';
import { staffFor, stepUpHeaders } from '../test-staff.ts';
import { ApprovalService, approversRequired, SECOND_APPROVER_THRESHOLD_MINOR, type ApprovalKind, type Approver } from './service.ts';
import { roleStanding } from './standing.ts';
import { approvalsAsGiven } from '../test-approvals.ts';

let db: TestDatabase;
let approvals: ApprovalService;
const now = new Date('2026-11-01T10:00:00Z');
const finance1 = { partyId: uuidv7(), role: 'finance' };
const finance2 = { partyId: uuidv7(), role: 'finance' };
const staff = { partyId: uuidv7(), role: 'staff' };
const admin1 = { partyId: uuidv7(), role: 'admin' };
const admin2 = { partyId: uuidv7(), role: 'admin' };

beforeAll(async () => {
  db = await createTestDatabase();
  approvals = new ApprovalService(db);
}, 60_000);
afterAll(async () => db.close());

describe('approversRequired', () => {
  it('two for money flags and bindings; two for institution money over ₪5,000; one otherwise', () => {
    expect(approversRequired('flag_flip')).toBe(2);
    expect(approversRequired('provider_binding')).toBe(2);
    expect(approversRequired('zuz_staff_change')).toBe(2); // T-1487 TST-ADM-002 (p)
    expect(approversRequired('allowance_run', money(500_000n, 'ILS'))).toBe(1);
    expect(approversRequired('allowance_run', money(500_001n, 'ILS'))).toBe(2);
    expect(approversRequired('payout', money(300_000n, 'ILS'))).toBe(1);
  });

  // T-2331: the values are written out here, so a change of one is a change of this test.
  it.each([['ILS', 500_000n], ['USD', 125_000n]] as const)('%s has one named value: just below and at it one approver, just above it two', (currency, value) => {
    expect(SECOND_APPROVER_THRESHOLD_MINOR[currency]).toBe(value);
    for (const kind of ['allowance_run', 'payout'] as const) expect([value - 1n, value, value + 1n].map((minor) => approversRequired(kind, money(minor, currency))), kind).toEqual([1, 1, 2]);
  });
});

describe('ApprovalService (REQ-INS-004)', () => {
  it('an allowance run over ₪5,000 is awaiting_second_approval after the requester, approved after a distinct finance user', async () => {
    const r = await approvals.request({ kind: 'allowance_run', subject: 'allowance:sched-1:2026-11-01', scope: 'org_1', requestedBy: finance1, amount: money(900_000n, 'ILS') }, now);
    expect(r).toMatchObject({ status: 'awaiting_second_approval', required: 2, approvals: 1 });
    expect(await approvals.isApproved('allowance_run', 'allowance:sched-1:2026-11-01')).toBe(false);
    await expect(approvals.decide(r.id, finance1, 'approve', now, { expectedKind: 'allowance_run' })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' }); // one person decides once
    await expect(approvals.decide(r.id, staff, 'approve', now, { expectedKind: 'allowance_run' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const done = await approvals.decide(r.id, finance2, 'approve', now, { expectedKind: 'allowance_run' });
    expect(done).toMatchObject({ status: 'approved', approvals: 2 });
    expect(await approvals.isApproved('allowance_run', 'allowance:sched-1:2026-11-01')).toBe(true);
    await expect(approvals.decide(r.id, finance2, 'approve', now, { expectedKind: 'allowance_run' })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });

  it('a run under ₪5,000 is approved by the requester alone; the request is idempotent per subject', async () => {
    const r = await approvals.request({ kind: 'allowance_run', subject: 'allowance:sched-2:2026-11-01', scope: 'org_1', requestedBy: finance1, amount: money(100_000n, 'ILS') }, now);
    expect(r.status).toBe('approved');
    const again = await approvals.request({ kind: 'allowance_run', subject: 'allowance:sched-2:2026-11-01', scope: 'org_1', requestedBy: finance2, amount: money(100_000n, 'ILS') }, now);
    expect(again.id).toBe(r.id);
  });

  it('a rejection ends the request; an expired request cannot be decided', async () => {
    const r = await approvals.request({ kind: 'payout', subject: 'payout:1', scope: 'org_1', requestedBy: finance1, amount: money(800_000n, 'ILS') }, now);
    expect((await approvals.decide(r.id, finance2, 'reject', now, { expectedKind: 'payout', reason: 'wrong payee' })).status).toBe('rejected');
    const e = await approvals.request({ kind: 'payout', subject: 'payout:2', scope: 'org_1', requestedBy: finance1, amount: money(800_000n, 'ILS'), ttlMs: 1000 }, now);
    await expect(approvals.decide(e.id, finance2, 'approve', new Date(now.getTime() + 1001), { expectedKind: 'payout' })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect((await approvals.get(e.id))!.status).toBe('expired');
  });
});

describe('an institution cannot split a payout to stay under the threshold (T-0545, F43)', () => {
  const inst = uuidv7();
  const other = uuidv7();
  const payout = (scope: string, subject: string, minor: bigint, at: Date) => approvals.request({ kind: 'payout', subject, scope, requestedBy: finance1, amount: money(minor, 'ILS') }, at);

  it('payouts under the threshold alone need one approver, until the day\'s total passes it: then each further one needs a second, different person', async () => {
    const first = await payout(inst, 'payout:split-1', 300_000n, now);
    expect(first).toMatchObject({ required: 1, status: 'approved' });
    // 300,000 + 200,000 is exactly the threshold: not over it.
    expect(await payout(inst, 'payout:split-2', 200_000n, now)).toMatchObject({ required: 1, status: 'approved' });
    const third = await payout(inst, 'payout:split-3', 499_900n, now);
    expect(third).toMatchObject({ required: 2, status: 'awaiting_second_approval', approvals: 1 });
    await expect(approvals.decide(third.id, finance1, 'approve', now, { expectedKind: 'payout' })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await approvals.decide(third.id, finance2, 'approve', now, { expectedKind: 'payout' })).toMatchObject({ status: 'approved', approvals: 2 });
  });

  it('twenty payouts of ₪4,999 by one person: the first one is alone, the rest need a second approver', async () => {
    const scope = uuidv7();
    const results = [];
    for (let i = 0; i < 20; i++) results.push(await payout(scope, `payout:twenty-${i}`, 499_900n, now));
    expect(results[0]).toMatchObject({ required: 1 });
    expect(results.slice(1).every((r) => r.required === 2 && r.status === 'awaiting_second_approval')).toBe(true);
  });

  it('another institution\'s payouts, a rejected or expired one, and one older than a day do not count; a replay is the same request', async () => {
    const scope = uuidv7();
    expect(await payout(other, 'payout:o-1', 450_000n, now)).toMatchObject({ required: 1 });
    expect(await payout(scope, 'payout:c-1', 450_000n, new Date(now.getTime() - 25 * 3_600_000))).toMatchObject({ required: 1 });
    const gone = await payout(scope, 'payout:c-2', 600_000n, new Date(now.getTime() - 3_600_000));
    expect(gone).toMatchObject({ required: 2, status: 'awaiting_second_approval' });
    await approvals.decide(gone.id, finance2, 'reject', now, { expectedKind: 'payout', reason: 'wrong payee' });
    expect(await payout(scope, 'payout:c-3', 400_000n, now)).toMatchObject({ required: 1 });
    const again = await payout(scope, 'payout:c-3', 400_000n, now);
    expect(again.required).toBe(1);
    expect(await payout(scope, 'payout:c-4', 200_000n, now)).toMatchObject({ required: 2 });
  });
});

describe('ApprovalService.expire (T-0549)', () => {
  it('marks an open request expired once and leaves a decided one as it is', async () => {
    const open = await approvals.request({ kind: 'payout', subject: 'payout:exp-1', scope: 'org_2', requestedBy: finance1, amount: money(800_000n, 'ILS') }, now);
    await approvals.expire(open.id, now);
    expect((await approvals.get(open.id))!.status).toBe('expired');
    await approvals.expire(open.id, new Date(now.getTime() + 1000));
    expect((await approvals.get(open.id))!.status).toBe('expired');
    const done = await approvals.request({ kind: 'payout', subject: 'payout:exp-2', scope: 'org_2', requestedBy: finance1, amount: money(100_000n, 'ILS') }, now);
    expect(done.status).toBe('approved');
    await approvals.expire(done.id, now);
    expect((await approvals.get(done.id))!.status).toBe('approved');
  });
});

describe('ApprovalService (REQ-ADM-002)', () => {
  it('a money flag flip needs two distinct admins; with one approval the flag stays unchanged', async () => {
    const r = await approvals.request({ kind: 'flag_flip', subject: 'wallet.enabled', scope: 'platform', requestedBy: admin1, payload: { from: false, to: true } }, now);
    expect(r).toMatchObject({ status: 'awaiting_second_approval', required: 2, approvals: 0 });
    const one = await approvals.decide(r.id, admin1, 'approve', now, { expectedKind: 'flag_flip' });
    expect(one.status).toBe('awaiting_second_approval');
    expect(await approvals.isApproved('flag_flip', 'wallet.enabled')).toBe(false);
    await expect(approvals.decide(r.id, admin1, 'approve', now, { expectedKind: 'flag_flip' })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    await expect(approvals.decide(r.id, finance1, 'approve', now, { expectedKind: 'flag_flip' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect((await approvals.decide(r.id, admin2, 'approve', now, { expectedKind: 'flag_flip' })).status).toBe('approved');
    expect(await approvals.isApproved('flag_flip', 'wallet.enabled')).toBe(true);
  });

  it('decisions are insert-only for the app role', async () => {
    await db.asRole('club_app', async (app) => {
      await expect(app.query(`update ops.approval_decision set decision = 'approve'`)).rejects.toMatchObject({ code: '42501' });
    });
  });
});

// T-1502 (ADR-020 section 5): decide() decides only the kind its caller expects, on the caller's transaction, with a check after the row lock.
describe('ApprovalService.decide expects a kind (T-1502, TST-ADM-002 a to e)', () => {
  const KINDS: ApprovalKind[] = ['allowance_run', 'payout', 'flag_flip', 'provider_binding', 'ledger_correction', 'fx_rate', 'staff_grant', 'institution_deposit', 'credit_limit', 'kyb_decision', 'price_rule', 'plan_version', 'legal_publish', 'zuz_staff_change', 'risk_tier_change'];
  const decisions = async (id: string) => Number((await db.query<{ n: string }>('select count(*)::text as n from ops.approval_decision where request_id = $1', [id])).rows[0]!.n);
  const open = (kind: ApprovalKind, subject: string, requestedBy = admin1) => approvals.request({ kind, subject, scope: 'platform', requestedBy, payload: {} }, now);
  const refusal = async (p: Promise<unknown>) => p.then(() => undefined, (e: unknown) => e as DomainError);

  it('refuses a request of any other kind with the unknown-id answer, records nothing and leaves the request open (table over every kind pair)', async () => {
    const unknown = await refusal(approvals.decide(uuidv7(), admin2, 'approve', now, { expectedKind: 'flag_flip' }));
    expect(unknown).toMatchObject({ code: 'NOT_FOUND', message: 'Approval request not found' });
    for (const actual of KINDS) {
      const r = await open(actual, `t1502:pair:${actual}`);
      for (const expected of KINDS.filter((k) => k !== actual)) {
        const e = await refusal(approvals.decide(r.id, admin2, 'approve', now, { expectedKind: expected }));
        expect(e, `${actual} decided as ${expected}`).toMatchObject({ code: unknown!.code, message: unknown!.message });
      }
      const e = await refusal(approvals.decide(r.id, admin2, 'reject', now, { expectedKind: KINDS.find((k) => k !== actual)!, reason: 'no' }));
      expect(e).toMatchObject({ code: 'NOT_FOUND' });
      expect(await decisions(r.id)).toBe(r.approvals);
      expect((await approvals.get(r.id))!.status).toBe(r.status);
    }
  });

  it('decides a request of the expected kind, alone or in a list of kinds, exactly as before', async () => {
    const a = await open('flag_flip', 't1502:ok-1');
    expect((await approvals.decide(a.id, admin1, 'approve', now, { expectedKind: 'flag_flip', reason: 'proposed' })).approvals).toBe(1);
    const b = await open('credit_limit', 't1502:ok-2');
    expect(await approvals.decide(b.id, admin1, 'approve', now, { expectedKind: ['flag_flip', 'credit_limit'] })).toMatchObject({ approvals: 1, status: 'awaiting_second_approval' });
    expect(await refusal(approvals.decide(b.id, admin2, 'approve', now, { expectedKind: [] }))).toMatchObject({ code: 'NOT_FOUND' });
  });

  it('the wrong kind answers NOT_FOUND before expiry, status and role are looked at: an expired or decided request of another kind is not expired, not revealed', async () => {
    const e = await approvals.request({ kind: 'payout', subject: 't1502:exp', scope: 'o', requestedBy: finance1, amount: money(800_000n, 'ILS'), ttlMs: 1000 }, now);
    const late = new Date(now.getTime() + 5000);
    expect(await refusal(approvals.decide(e.id, finance2, 'approve', late, { expectedKind: 'flag_flip' }))).toMatchObject({ code: 'NOT_FOUND' });
    expect((await approvals.get(e.id))!.status).toBe('awaiting_second_approval');
    const done = await approvals.request({ kind: 'allowance_run', subject: 't1502:done', scope: 'o', requestedBy: finance1, amount: money(100_000n, 'ILS') }, now);
    expect(done.status).toBe('approved');
    expect(await refusal(approvals.decide(done.id, finance2, 'approve', now, { expectedKind: 'payout' }))).toMatchObject({ code: 'NOT_FOUND' });
    // With the right kind the same expired request is still refused as expired, and is then marked so.
    expect(await refusal(approvals.decide(e.id, finance2, 'approve', late, { expectedKind: 'payout' }))).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect((await approvals.get(e.id))!.status).toBe('expired');
  });

  it('reads the request under its row lock first: the kind is judged on the locked row, with no unlocked read before it (c)', async () => {
    const r = await open('credit_limit', 't1502:lock-order');
    const log: string[] = [];
    const spy = (c: SqlClient): SqlClient => ({ query: (text, params) => (log.push(text), c.query(text, params)) });
    const spied: Database = { query: spy(db).query, transaction: (fn) => db.transaction((tx) => fn(spy(tx))) };
    await new ApprovalService(spied).decide(r.id, admin1, 'approve', now, { expectedKind: 'credit_limit' });
    const firstRead = log.findIndex((q) => /from ops\.approval_request/.test(q));
    expect(log[firstRead]).toMatch(/for update/);
    const wrong = await open('credit_limit', 't1502:lock-order-2');
    log.length = 0;
    await refusal(new ApprovalService(spied).decide(wrong.id, admin1, 'approve', now, { expectedKind: 'flag_flip' }));
    expect(log.filter((q) => /approval_request/.test(q))).toHaveLength(1);
    expect(log.find((q) => /approval_request/.test(q))).toMatch(/for update/);
    expect(log.some((q) => /insert into ops\.approval_decision|update ops\.approval_request/.test(q))).toBe(false);
  });

  it('a check runs after the role rules on the locked row; one that throws leaves no decision and the status unchanged; one that writes through tx commits with the decision (c)', async () => {
    const r = await open('flag_flip', 't1502:check');
    const seen: string[] = [];
    const boom = await refusal(approvals.decide(r.id, admin2, 'approve', now, { expectedKind: 'flag_flip', check: async (row) => { seen.push(row.kind); throw new DomainError('FORBIDDEN', 'floor'); } }));
    expect(boom).toMatchObject({ code: 'FORBIDDEN', message: 'floor' });
    expect(seen).toEqual(['flag_flip']);
    expect(await decisions(r.id)).toBe(0);
    expect((await approvals.get(r.id))!.status).toBe('awaiting_second_approval');
    // A role refusal comes before the check; a wrong kind never reaches it.
    let ran = 0;
    const check = async () => { ran += 1; };
    expect(await refusal(approvals.decide(r.id, finance1, 'approve', now, { expectedKind: 'flag_flip', check }))).toMatchObject({ code: 'FORBIDDEN' });
    expect(await refusal(approvals.decide(r.id, admin2, 'approve', now, { expectedKind: 'credit_limit', check }))).toMatchObject({ code: 'NOT_FOUND' });
    expect(ran).toBe(0);
    await db.query('create table if not exists t1502_marker (request_id uuid primary key)');
    const ok = await approvals.decide(r.id, admin2, 'approve', now, { expectedKind: 'flag_flip', check: async (row, tx) => { await tx.query('insert into t1502_marker (request_id) values ($1)', [row.id]); } });
    expect(ok).toMatchObject({ approvals: 1 });
    expect((await db.query('select 1 from t1502_marker where request_id = $1', [r.id])).rows).toHaveLength(1);
    // And a throwing check rolls its own write back with the decision.
    const r2 = await open('flag_flip', 't1502:check-2');
    await refusal(approvals.decide(r2.id, admin2, 'approve', now, { expectedKind: 'flag_flip', check: async (row, tx) => { await tx.query('insert into t1502_marker (request_id) values ($1)', [row.id]); throw new DomainError('FORBIDDEN', 'late'); } }));
    expect((await db.query('select 1 from t1502_marker where request_id = $1', [r2.id])).rows).toHaveLength(0);
    expect(await decisions(r2.id)).toBe(0);
  });

  it('with the caller\'s tx, the decision is part of the outer transaction: rolled back with it, committed with it (d)', async () => {
    const r = await open('credit_limit', 't1502:tx-decide');
    const rolled = await refusal(db.transaction(async (tx) => {
      const after = await approvals.decide(r.id, admin1, 'approve', now, { expectedKind: 'credit_limit', tx });
      expect(after.approvals).toBe(1);
      throw new DomainError('VALIDATION_FAILED', 'outer step failed');
    }));
    expect(rolled).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(await decisions(r.id)).toBe(0);
    expect((await approvals.get(r.id))!.status).toBe('awaiting_second_approval');
    await db.transaction(async (tx) => { await approvals.decide(r.id, admin1, 'approve', now, { expectedKind: 'credit_limit', tx }); });
    expect(await decisions(r.id)).toBe(1);
  });

  it('request() on the caller\'s tx leaves no request when the outer transaction rolls back, and finds its own row inside it (e)', async () => {
    let inside: string | undefined;
    await refusal(db.transaction(async (tx) => {
      const r = await approvals.request({ kind: 'credit_limit', subject: 't1502:tx-request', scope: 'platform', requestedBy: admin1, payload: {} }, now, { tx });
      inside = r.id;
      expect(r).toMatchObject({ status: 'awaiting_second_approval' });
      throw new DomainError('VALIDATION_FAILED', 'outer step failed');
    }));
    expect(inside).toBeDefined();
    expect(await approvals.find('credit_limit', 't1502:tx-request')).toBeUndefined();
    // A second request for the same subject on a tx is the same row, and does not poison the transaction.
    const both = await db.transaction(async (tx) => {
      const a = await approvals.request({ kind: 'credit_limit', subject: 't1502:tx-twice', scope: 'platform', requestedBy: admin1, payload: {} }, now, { tx });
      const b = await approvals.request({ kind: 'credit_limit', subject: 't1502:tx-twice', scope: 'platform', requestedBy: admin2, payload: {} }, now, { tx });
      return [a.id, b.id];
    });
    expect(both[0]).toBe(both[1]);
  });
});

describe('an expiry found on the caller\'s tx belongs to the caller (T-1502)', () => {
  it('is rolled back when the caller rolls back: the request stays open, and a later decide without a tx marks it expired', async () => {
    const e = await approvals.request({ kind: 'payout', subject: 't1502:tx-expiry', scope: 'o', requestedBy: finance1, amount: money(800_000n, 'ILS'), ttlMs: 1000 }, now);
    const late = new Date(now.getTime() + 5000);
    await db.transaction(async (tx) => {
      const refused = await approvals.decide(e.id, finance2, 'approve', late, { expectedKind: 'payout', tx }).then(() => undefined, (x: unknown) => x as DomainError);
      expect(refused).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', message: 'Request expired' });
      expect((await approvals.get(e.id, tx))!.status).toBe('expired');
      throw new DomainError('VALIDATION_FAILED', 'caller rolls back');
    }).catch((x: unknown) => expect(x).toMatchObject({ code: 'VALIDATION_FAILED' }));
    expect((await approvals.get(e.id))!.status).toBe('awaiting_second_approval');
    await expect(approvals.decide(e.id, finance2, 'approve', late, { expectedKind: 'payout' })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect((await approvals.get(e.id))!.status).toBe('expired');
  });
});

describe('a route for one kind given a request of another is refused with nothing changed (T-1502, TST-ADM-002 a, b)', () => {
  const T = new Date('2026-11-01T09:00:00Z');
  const OHR = uuidv7(T);
  const ROUTES: { name: string; url: (id: string) => string; kind: ApprovalKind; member?: true }[] = [
    { name: 'flag flips', url: (id) => `/v1/admin/flag-flips/${id}/approve`, kind: 'flag_flip' },
    { name: 'credit limits', url: (id) => `/v1/admin/credit-limits/${id}/approve`, kind: 'credit_limit' },
    { name: 'staff grants', url: (id) => `/v1/admin/staff-grants/${id}/approve`, kind: 'staff_grant' },
    { name: 'KYB decisions', url: (id) => `/v1/admin/kyb/decisions/${id}/approve`, kind: 'kyb_decision' },
    { name: 'ledger corrections', url: (id) => `/v1/admin/ledger-corrections/${id}/approve`, kind: 'ledger_correction' },
    { name: 'legal documents', url: (id) => `/v1/admin/legal/documents/${id}/approve`, kind: 'legal_publish' },
    // The institution's own route (routes.ts:159): an institution admin with a fresh step-up, not a staff token.
    { name: 'institution staff grants', url: (id) => `/v1/institutions/${OHR}/staff-grants/${id}/approve`, kind: 'staff_grant', member: true },
  ];
  const decided = async (id: string) => (await db.query<{ n: string }>('select count(*)::text as n from ops.approval_decision where request_id = $1', [id])).rows[0]!.n;
  let call: (url: string, as: string) => Promise<{ status: number; body?: unknown }>;
  let callMember: (url: string) => Promise<{ status: number; body?: unknown }>;
  beforeAll(async () => {
    const pair = await generateKeyPair('ES256');
    const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'admin-1502', alg: 'ES256', use: 'sig' };
    const app = approvalsAsGiven(createApp({ db, registry: new SimulatorHost().registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', staffJwks: [jwk], clock: () => T }));
    const token = (sub: string) => staffFor(db, sub, ['admin', 'finance', 'compliance'], { key: pair.privateKey, kid: 'admin-1502', now: T }).then((x) => x.token(T));
    call = async (url, as) => dispatch(app, { method: 'POST', url, headers: await stepUpHeaders(app.services.identity, { authorization: `Bearer ${await token(as)}` }, T), rawBody: '', now: T });
    // An institution admin: OTP, passkey, a role token and a fresh step-up, as in the team tests.
    const sv = app.services;
    const started = await sv.otp.start({ phone: '+972501509001', locale: 'he' });
    const verified = await sv.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
    const device = new SimPasskeyDevice();
    const r1 = await sv.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'web-1502', deviceName: 'Console' });
    const r2 = await sv.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'web-1502', deviceName: 'Console', response: await device.register(r1.options!) });
    const partyId = (await sv.tokens.verifyAccess(r2.tokens!.accessToken)).partyId;
    await sv.identity.setUserRoles(partyId, ['member', 'org_admin']);
    const access = (await sv.tokens.issue({ partyId, deviceId: 'web-1502', roles: ['member', 'org_admin'] })).accessToken;
    const principal = await sv.tokens.verifyAccess(access);
    const su = await sv.stepUp.start(principal);
    const stepUp = (await sv.stepUp.complete(principal, await device.authenticate(su.options))).stepUpToken;
    await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Ohr', 'IL')`, [OHR]);
    await db.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'admin')`, [partyId, OHR]);
    callMember = async (url) => dispatch(app, { method: 'POST', url, headers: { authorization: `Bearer ${access}`, 'x-step-up': stepUp }, rawBody: '', now: T });
  }, 60_000);

  it('a credit_limit request id given to /admin/flag-flips/{id}/approve answers 404, decides nothing and stays open (a)', async () => {
    const inst = uuidv7();
    await db.query(`insert into org.institution (id, name, market) values ($1, 'Credit Test', 'IL')`, [inst]);
    await decideKyb(db, inst);
    const credit = await approvals.request({ kind: 'credit_limit', subject: 't1502:route-credit', scope: 'platform', requestedBy: admin1, payload: { institutionId: inst, limitMinor: '100', currency: 'ILS', reason: 'x' } }, T);
    await approvals.decide(credit.id, admin1, 'approve', T, { expectedKind: 'credit_limit', reason: 'proposed' });
    const res = await call(`/v1/admin/flag-flips/${credit.id}/approve`, 'ops-2');
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ code: 'NOT_FOUND' });
    expect(await decided(credit.id)).toBe('1');
    expect((await approvals.get(credit.id))!.status).toBe('awaiting_second_approval');
    // The positive half: the same id through its own route is decided and approved by the second admin.
    const ok = await call(`/v1/admin/credit-limits/${credit.id}/approve`, 'ops-2');
    expect(ok.status).toBe(200);
    expect(await decided(credit.id)).toBe('2');
    expect((await approvals.get(credit.id))!.status).toBe('approved');
  });

  it('every approve route refuses a request of any other kind with 404 and no decision row (b)', async () => {
    for (const route of ROUTES) {
      for (const other of ['credit_limit', 'flag_flip', 'staff_grant', 'payout', 'price_rule'] as ApprovalKind[]) {
        if (other === route.kind) continue;
        const r = await approvals.request({ kind: other, subject: `t1502:route:${route.kind}:${other}`, scope: 'platform', requestedBy: admin1, ...(other === 'payout' ? { amount: money(800_000n, 'ILS') } : {}), payload: {} }, T);
        const res = route.member ? await callMember(route.url(r.id)) : await call(route.url(r.id), 'ops-2');
        expect(res.status, `${route.name} given a ${other}`).toBe(404);
        // The institution route answers 404 for a failed setup too (own()); this message appears only after the admin and step-up checks passed.
        if (route.member) expect(res.body, `${route.name} given a ${other}`).toMatchObject({ code: 'NOT_FOUND', detail: 'Grant not found' });
        expect(await decided(r.id), `${route.name} given a ${other}`).toBe(String(r.approvals));
        expect((await approvals.get(r.id))!.status).toBe(r.status);
      }
    }
  });
});

describe('an eSIM order is settled by two finance members (T-1840, REQ-ADM-005)', () => {
  it('the new kind needs two finance members: the proposal is the first, and a different finance member gives the second', async () => {
    expect(approversRequired('addon_resolution')).toBe(2);
    const r = await approvals.request({ kind: 'addon_resolution', subject: 'addon-resolution:t1840', scope: 'platform', requestedBy: finance1, payload: {} }, now);
    expect(r).toMatchObject({ required: 2, approvals: 1, status: 'awaiting_second_approval' });
    const decide = (by: { partyId: string; role: string }, decision: 'approve' | 'reject') => approvals.decide(r.id, by, decision, now, { expectedKind: 'addon_resolution' });
    for (const by of [staff, admin1, finance1, { partyId: finance2.partyId, role: 'ops' }]) {
      for (const decision of ['approve', 'reject'] as const) await expect(decide(by, decision)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    expect(await decide(finance2, 'approve')).toMatchObject({ approvals: 2, status: 'approved' });
  });
});

describe('a refund paid by hand is settled by two finance members (T-2133, TST-ADM-002)', () => {
  it('the new kind needs two finance members: the proposal is the first, and a different finance member gives the second', async () => {
    expect(approversRequired('closure_refund')).toBe(2);
    const r = await approvals.request({ kind: 'closure_refund', subject: 'closure-refund:t2133', scope: 'platform', requestedBy: finance1, payload: {} }, now);
    expect(r).toMatchObject({ required: 2, approvals: 1, status: 'awaiting_second_approval' });
    const decide = (by: { partyId: string; role: string }, decision: 'approve' | 'reject') => approvals.decide(r.id, by, decision, now, { expectedKind: 'closure_refund' });
    for (const by of [staff, admin1, finance1, { partyId: finance2.partyId, role: 'ops' }]) {
      for (const decision of ['approve', 'reject'] as const) await expect(decide(by, decision)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    expect(await decide(finance2, 'approve')).toMatchObject({ approvals: 2, status: 'approved' });
  });
});

describe('a held payout is ended by two finance members (T-2163, TST-ADM-002)', () => {
  it('the new kind needs two finance members: the proposal is the first, and a different finance member gives the second', async () => {
    expect(approversRequired('payout_end')).toBe(2);
    const r = await approvals.request({ kind: 'payout_end', subject: 'payout-end:t2163', scope: 'platform', requestedBy: finance1, payload: {} }, now);
    expect(r).toMatchObject({ required: 2, approvals: 1, status: 'awaiting_second_approval' });
    const decide = (by: { partyId: string; role: string }, decision: 'approve' | 'reject') => approvals.decide(r.id, by, decision, now, { expectedKind: 'payout_end' });
    for (const by of [staff, admin1, finance1, { partyId: finance2.partyId, role: 'ops' }, { partyId: finance2.partyId, role: 'org_admin' }]) {
      for (const decision of ['approve', 'reject'] as const) await expect(decide(by, decision)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    expect(await decide(finance2, 'approve')).toMatchObject({ approvals: 2, status: 'approved' });
  });
});

describe('a stuck per-diem load is ended by two finance members (T-2381, TST-ADM-005)', () => {
  it('the new kind needs two finance members: the proposal is the first, and a different finance member gives the second', async () => {
    expect(approversRequired('topup_end')).toBe(2);
    const r = await approvals.request({ kind: 'topup_end', subject: 'topup-end:t2381', scope: 'platform', requestedBy: finance1, payload: {} }, now);
    expect(r).toMatchObject({ required: 2, approvals: 1, status: 'awaiting_second_approval' });
    const decide = (by: { partyId: string; role: string }, decision: 'approve' | 'reject') => approvals.decide(r.id, by, decision, now, { expectedKind: 'topup_end' });
    for (const by of [staff, admin1, finance1, { partyId: finance2.partyId, role: 'ops' }, { partyId: finance2.partyId, role: 'org_admin' }]) {
      for (const decision of ['approve', 'reject'] as const) await expect(decide(by, decision)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    expect(await decide(finance2, 'approve')).toMatchObject({ approvals: 2, status: 'approved' });
  });
});

describe('a risk level change takes two compliance people, neither of them the member (T-1911, TST-ADM-007)', () => {
  const member = uuidv7();
  const c1 = { partyId: uuidv7(), role: 'compliance' };
  const c2 = { partyId: uuidv7(), role: 'compliance' };
  const open = (subject: string) => approvals.request({ kind: 'risk_tier_change', subject, scope: 'platform', requestedBy: c1, payload: { partyId: member } }, now);
  const decide = (id: string, by: { partyId: string; role: string }, decision: 'approve' | 'reject') => approvals.decide(id, by, decision, now, { expectedKind: 'risk_tier_change' });

  it('needs two; the request alone decides nothing', async () => {
    expect(approversRequired('risk_tier_change')).toBe(2);
    expect(await open('risk-tier:1')).toMatchObject({ required: 2, approvals: 0, status: 'awaiting_second_approval' });
  });

  it('the proposer\'s decision is the first of the two, and the second comes from another compliance person', async () => {
    const r = await open('risk-tier:2');
    for (const by of [staff, admin1, finance1, { partyId: member, role: 'compliance' }]) {
      await expect(decide(r.id, by, 'approve')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    await expect(decide(r.id, c1, 'reject')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await decide(r.id, c1, 'approve')).toMatchObject({ approvals: 1, status: 'awaiting_second_approval' });
    for (const decision of ['approve', 'reject'] as const) await expect(decide(r.id, c1, decision)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await decide(r.id, c2, 'approve')).toMatchObject({ approvals: 2, status: 'approved' });
  });
});

// T-2124: the service as it runs, with the role reader, over role rows in the database.
describe('an approval counts only while its approver holds the role it was given in (T-2124, TST-ADM-002, TST-INS-004, TST-INS-020)', () => {
  const institutionId = uuidv7();
  let held: ApprovalService;
  let serial = 0;
  beforeAll(async () => {
    held = new ApprovalService(db, roleStanding);
    await db.query(`insert into org.institution (id, name, market) values ($1, 'T-2124 institution', 'IL')`, [institutionId]);
  });

  interface Person extends Approver {
    lose: Record<string, () => Promise<unknown>>;
    regain: () => Promise<unknown>;
  }
  const grant = (staffId: string, role: string) => db.query('insert into identity.staff_role (id, staff_id, role, granted_at) values ($1, $2, $3, $4)', [uuidv7(), staffId, role, now]);
  const revoke = (staffId: string) => db.query('update identity.staff_role set revoked_at = $2 where staff_id = $1 and revoked_at is null', [staffId, now]);
  async function zuz(role: string): Promise<Person> {
    const partyId = uuidv7();
    await db.query(`insert into identity.staff_account (id, display_name, email_sealed, email_index, status, created_via, created_at, status_changed_at) values ($1, 'T-2124', $2, $2, 'active', 'invite', $3, $3)`, [partyId, Buffer.from(partyId), now]);
    await grant(partyId, role);
    return {
      partyId,
      role,
      lose: {
        'revoked': () => revoke(partyId),
        'changed': async () => (await revoke(partyId), grant(partyId, role === 'support' ? 'ops' : 'support')),
        'suspended': () => db.query(`update identity.staff_account set status = 'suspended' where id = $1`, [partyId]),
      },
      regain: () => grant(partyId, role),
    };
  }
  /** `row` is the person's `org.staff` role, `role` the one their approval is recorded in. */
  async function org(role: string, row: 'finance' | 'admin'): Promise<Person> {
    const partyId = uuidv7();
    await db.query('insert into org.staff (party_id, institution_id, role) values ($1, $2, $3)', [partyId, institutionId, row]);
    const set = (to: string, active: boolean) => db.query('update org.staff set role = $2, active = $3 where party_id = $1', [partyId, to, active]);
    return { partyId, role, lose: { removed: () => set(row, false), changed: () => set('staff', true) }, regain: () => set(row, true) };
  }

  interface Shape {
    person: () => Promise<Person>;
    losses: readonly string[];
    /** `request` itself writes the requester's approval. */
    opensApproved?: true;
    /** The requester may not approve: the request is someone else's. */
    otherRequester?: true;
    amount?: ReturnType<typeof money>;
    scope?: string;
    payload?: Record<string, unknown>;
  }
  const zuzShape = (role: string, extra: Partial<Shape> = {}): Shape => ({ person: () => zuz(role), losses: ['revoked', 'changed', 'suspended'], ...extra });
  const orgShape = (role: string, row: 'finance' | 'admin', extra: Partial<Shape> = {}): Shape => ({ person: () => org(role, row), losses: ['removed', 'changed'], ...extra });
  const large = money(800_000n, 'ILS');
  /** Every kind: a new one does not compile until it is listed. */
  const BY_KIND: Record<ApprovalKind, Shape> = {
    allowance_run: orgShape('finance', 'finance', { opensApproved: true, amount: large, scope: institutionId }),
    payout: orgShape('finance', 'finance', { opensApproved: true, amount: large, scope: institutionId }),
    flag_flip: zuzShape('admin'),
    provider_binding: zuzShape('admin'),
    ledger_correction: zuzShape('finance', { otherRequester: true }),
    fx_rate: zuzShape('finance'),
    staff_grant: zuzShape('admin', { payload: { institutionId } }),
    institution_deposit: zuzShape('finance', { scope: institutionId }),
    credit_limit: zuzShape('admin'),
    kyb_decision: zuzShape('compliance'),
    price_rule: zuzShape('finance'),
    plan_version: zuzShape('finance'),
    legal_publish: zuzShape('admin'),
    zuz_staff_change: zuzShape('admin', { opensApproved: true }),
    risk_tier_change: zuzShape('compliance'),
    fx_conversion_end: zuzShape('finance', { otherRequester: true }),
    addon_resolution: zuzShape('finance', { opensApproved: true }),
    closure_refund: zuzShape('finance', { opensApproved: true }),
    payout_end: zuzShape('finance', { opensApproved: true }),
    topup_end: zuzShape('finance', { opensApproved: true }),
  };
  const shapes: [string, ApprovalKind, Shape][] = [
    ...(Object.entries(BY_KIND) as [ApprovalKind, Shape][]).map(([kind, s]): [string, ApprovalKind, Shape] => [kind, kind, s]),
    ['staff_grant by the institution\'s admin', 'staff_grant', orgShape('org_admin', 'admin', { payload: { institutionId } })],
  ];

  /** A request with one approval, `first`'s. */
  async function opened(kind: ApprovalKind, s: Shape) {
    const first = await s.person();
    const subject = `t2124:${kind}:${++serial}`;
    const requestedBy = s.otherRequester ? await s.person() : first;
    let r = await held.request({ kind, subject, scope: s.scope ?? 'platform', requestedBy, payload: s.payload ?? {}, ...(s.amount ? { amount: s.amount } : {}) }, now);
    if (!s.opensApproved) r = await held.decide(r.id, first, 'approve', now, { expectedKind: kind });
    expect(r).toMatchObject({ required: 2, approvals: 1, status: 'awaiting_second_approval' });
    const approve = (by: Approver, check?: (seen: number) => void) => held.decide(r.id, by, 'approve', now, { expectedKind: kind, ...(check ? { check: async (row) => check(row.approvals) } : {}) });
    const run = async () => held.isApproved(kind, subject);
    return { id: r.id, first, approve, run };
  }

  it.each(shapes.flatMap(([name, kind, s]) => s.losses.map((loss) => [name, loss, kind, s] as const)))('%s, the first approver\'s role %s before the second approval: the request waits, and the next person with the role completes it', async (_name, loss, kind, s) => {
    const { id, first, approve, run } = await opened(kind, s);
    await first.lose[loss]!();
    expect(await approve(await s.person())).toMatchObject({ status: 'awaiting_second_approval', approvals: 2 });
    expect(await run()).toBe(false);
    expect((await db.query(`select 1 from ops.approval_decision where request_id = $1 and decided_by = $2 and decision = 'approve'`, [id, first.partyId])).rows).toHaveLength(1);
    expect((await approve(await s.person())).status).toBe('approved');
    expect(await run()).toBe(true);
  });

  it.each(shapes)('%s, the role given back before the second approval: the first approval counts', async (_name, kind, s) => {
    const { first, approve, run } = await opened(kind, s);
    await first.lose[s.losses[0]!]!();
    await first.regain();
    expect((await approve(await s.person())).status).toBe('approved');
    expect(await run()).toBe(true);
  });

  it.each(shapes)('%s, a second approver who no longer holds the role: the request waits', async (_name, kind, s) => {
    const { approve, run } = await opened(kind, s);
    const second = await s.person();
    await second.lose[s.losses[0]!]!();
    expect((await approve(second)).status).toBe('awaiting_second_approval');
    expect(await run()).toBe(false);
  });

  it.each(shapes)('%s: the check is told how many earlier approvals count', async (_name, kind, s) => {
    const intact = await opened(kind, s);
    const lost = await opened(kind, s);
    await lost.first.lose[s.losses[0]!]!();
    const seen: number[] = [];
    await intact.approve(await s.person(), (n) => seen.push(n));
    await lost.approve(await s.person(), (n) => seen.push(n));
    expect(seen).toEqual([1, 0]);
  });

  it('the first of two approvals reads no role rows and takes no floor lock, so a proposal keeps the lock order of admin/team.ts', async () => {
    const log: string[] = [];
    const spy = (c: SqlClient): SqlClient => ({ query: (text, params) => (log.push(text), c.query(text, params)) });
    const spied = new ApprovalService({ query: spy(db).query, transaction: (fn) => db.transaction((tx) => fn(spy(tx))) }, roleStanding);
    const by = await zuz('admin');
    await spied.request({ kind: 'zuz_staff_change', subject: 't2124:first', scope: 'platform', requestedBy: by }, now);
    expect(log.filter((q) => /for share|pg_advisory_xact_lock/.test(q))).toEqual([]);
  });

  it('a single-approver request is as before', async () => {
    for (const kind of ['payout', 'allowance_run'] as const) {
      const r = await held.request({ kind, subject: `t2124:single:${kind}`, scope: uuidv7(), requestedBy: { partyId: uuidv7(), role: 'finance' }, amount: money(100_000n, 'ILS') }, now);
      expect(r).toMatchObject({ required: 1, approvals: 1, status: 'approved' });
    }
  });
});

// T-2178 (REQ-ADM-002, TST-ADM-002): the person who made a request takes it back only by asking for that by name.
describe('ApprovalService.withdraw (T-2178)', () => {
  const me = { partyId: uuidv7(), role: 'finance' };
  const other = { partyId: uuidv7(), role: 'finance' };
  const admin = { partyId: me.partyId, role: 'admin' };
  const decisions = async (id: string) => (await db.query<{ decision: string }>('select decision from ops.approval_decision where request_id = $1', [id])).rows.map((d) => d.decision);
  const proposed = async (subject: string) => {
    const r = await approvals.request({ kind: 'fx_rate', subject, scope: 'platform', requestedBy: me }, now);
    return approvals.decide(r.id, me, 'approve', now, { expectedKind: 'fx_rate' });
  };

  it('ends the requester\'s own open request as rejected and writes no second decision; a repeat and a later approval are refused', async () => {
    const r = await proposed('t2178:mine');
    expect(await approvals.withdraw(r.id, me, now, { expectedKind: 'fx_rate' })).toMatchObject({ id: r.id, status: 'rejected', approvals: 1 });
    expect((await approvals.get(r.id))!.status).toBe('rejected');
    expect(await decisions(r.id)).toEqual(['approve']);
    expect((await db.query<{ at: Date }>('select decided_at as at from ops.approval_request where id = $1', [r.id])).rows[0]!.at).toEqual(now);
    await expect(approvals.withdraw(r.id, me, now, { expectedKind: 'fx_rate' })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    await expect(approvals.decide(r.id, other, 'approve', now, { expectedKind: 'fx_rate' })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });

  it('is for the requester only, on the kind asked for, while the request is open and in time', async () => {
    const r = await proposed('t2178:guards');
    await expect(approvals.withdraw(r.id, other, now, { expectedKind: 'fx_rate' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(approvals.withdraw(r.id, me, now, { expectedKind: 'price_rule' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(approvals.withdraw(uuidv7(), me, now, { expectedKind: 'fx_rate' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect((await approvals.get(r.id))!.status).toBe('awaiting_second_approval');
    const late = new Date(r.expiresAt);
    await expect(approvals.withdraw(r.id, me, late, { expectedKind: 'fx_rate' })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect((await approvals.get(r.id))!.status).toBe('expired');
    const done = await proposed('t2178:approved');
    await approvals.decide(done.id, other, 'approve', now, { expectedKind: 'fx_rate' });
    await expect(approvals.withdraw(done.id, me, now, { expectedKind: 'fx_rate' })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect((await approvals.get(done.id))!.status).toBe('approved');
  });

  it('the same person\'s "reject" of a request, of another kind or this one, stays a conflict and the request stays open', async () => {
    const flag = await approvals.request({ kind: 'flag_flip', subject: 't2178:flag', scope: 'platform', requestedBy: admin }, now);
    await approvals.decide(flag.id, admin, 'approve', now, { expectedKind: 'flag_flip' });
    for (const [r, by, kind] of [[flag, admin, 'flag_flip'], [await proposed('t2178:decide'), me, 'fx_rate']] as const) {
      await expect(approvals.decide(r.id, by, 'reject', now, { expectedKind: kind, reason: 'mine' })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      expect((await approvals.get(r.id))!.status).toBe('awaiting_second_approval');
      expect(await decisions(r.id)).toEqual(['approve']);
    }
  });
});
