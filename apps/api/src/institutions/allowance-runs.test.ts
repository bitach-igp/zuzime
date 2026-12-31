// TST-INS-003 over HTTP (T-0607): POST /institutions/{id}/allowance-runs previews and runs a schedule under
// the institution's own finance staff. With institutions.money off it answers FEATURE_OFF; over ₪5,000 the
// run waits until a second finance member asks for the same run (REQ-INS-004); each payment is an allowance
// transfer keyed by the run and the member; a rerun pays nobody twice.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { DomainError, money, uuidv7 } from '@zuz/domain';
import { MemberAccountSimulator, SIM_OTP_CODE, SimPasskeyDevice, fixedClock } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { RECOVERY_HOLD_MS } from '../auth/recovery.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { decideKyb } from '../test-institution.ts';
import { linkRef } from '../ops/external-ref.ts';
import { PERDIEM_ACCOUNT_REF } from '../wallet/member-accounts.ts';
import { putMarker } from '../ops/workflow-marker.ts';
import { workflowId } from './allowance/workflow.ts';
import { nextRunDate } from './allowance-runs.ts';
import { signedUp } from '../test-accounts.ts';

let db: TestDatabase;
let app: App;
let off: App;
const NOW = new Date('2026-11-10T09:00:00Z');
const INST = uuidv7(NOW);
const OTHER = uuidv7(NOW);
const tokens: Record<'finance1' | 'finance2' | 'otherFinance' | 'orgStaff', string> = { finance1: '', finance2: '', otherFinance: '', orgStaff: '' };
/** A fresh step-up token per access token: a run that moves money and a new schedule need one (REQ-AUTH-006). */
const stepUps = new Map<string, string>();
/** Takes a new step-up for finance1's session. */
let freshStepUp: () => Promise<string>;
let F1 = '';
let F2 = '';
const [OF, ST] = [uuidv7(NOW), uuidv7(NOW)];

/** The body with the count and total of a run that pays every member the schedule lists (T-2332); a preview, and a body that names its own, stay as they are. */
async function asPlanned(body: unknown): Promise<string> {
  const b = body as { scheduleId: string; dryRun?: boolean };
  if (b.dryRun !== false || 'expected' in b) return JSON.stringify(b);
  const s = (await db.query<{ amount_minor: string; currency: string; member_filter: string[] }>('select amount_minor::text, currency, member_filter from org.allowance_schedule where id = $1', [b.scheduleId])).rows[0]!;
  return JSON.stringify({ ...b, expected: { memberCount: s.member_filter.length, total: { minor: (BigInt(s.amount_minor) * BigInt(s.member_filter.length)).toString(), currency: s.currency } } });
}
const runAs = async (a: App, token: string, institution: string, body: unknown, key = `run-${uuidv7()}`, stepUp = stepUps.get(token) ?? '') =>
  dispatch(a, { method: 'POST', url: `/v1/institutions/${institution}/allowance-runs`, headers: { authorization: `Bearer ${token}`, 'idempotency-key': key, 'x-step-up': stepUp }, rawBody: await asPlanned(body), now: NOW });

/** A member signed up with OTP and a passkey, so their finance token can step up. */
async function signUp(a: App, phone: string): Promise<{ partyId: string; device: SimPasskeyDevice }> {
  const s = a.services;
  const started = await s.otp.start({ phone, locale: 'he' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `web-${phone}`, deviceName: 'Console' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `web-${phone}`, deviceName: 'Console', response: await device.register(r1.options!) });
  return { partyId: (await s.tokens.verifyAccess(r2.tokens!.accessToken)).partyId, device };
}

/** A schedule paying `amountMinor` to `count` new members of INST. */
async function schedule(amountMinor: bigint, count: number, institution = INST): Promise<{ id: string; members: string[] }> {
  const id = uuidv7();
  const members: string[] = [];
  for (let i = 0; i < count; i++) {
    const party = uuidv7();
    members.push(party);
    await app.services.accounts.provisionMember(party);
    await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, $3, $4, 'active')`, [uuidv7(), institution, `Student ${i}`, party]);
  }
  await db.query(`insert into org.allowance_schedule (id, institution_id, name, amount_minor, currency, cadence, member_filter, created_by) values ($1, $2, 'Weekly', $3, 'ILS', 'weekly', $4, $5)`, [id, institution, amountMinor.toString(), JSON.stringify(members), uuidv7()]);
  return { id, members };
}

beforeAll(async () => {
  db = await createTestDatabase();
  const host = new SimulatorHost();
  const signingKey = await generateSigningKey();
  const opts = { db, registry: host.registry, market: 'IL' as const, signingKey, issuer: 'https://api.zuz.example', clock: () => NOW };
  app = createApp({ ...opts, flags: new StaticFlags(undefined, { 'institutions.money': true }) });
  off = createApp({ ...opts, identity: app.services.identity, flags: new StaticFlags() });
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL'), ($2, 'Other', 'IL')`, [INST, OTHER]);
  for (const i of [INST, OTHER]) await decideKyb(db, i);
  const one = await signUp(app, '+972501230001');
  const two = await signUp(app, '+972501230002');
  [F1, F2] = [one.partyId, two.partyId];
  const [f1, f2, of, st] = [F1, F2, OF, ST];
  await db.query(`insert into org.staff (party_id, institution_id, role) values ($1, $5, 'finance'), ($2, $5, 'finance'), ($3, $6, 'finance'), ($4, $5, 'staff')`, [f1, f2, of, st, INST, OTHER]);
  const issue = async (partyId: string, role: string) => (await app.services.tokens.issue({ partyId: await signedUp(app.services.identity, partyId, [role]), deviceId: 'web', roles: [role] })).accessToken;
  for (const party of [f1, f2]) await app.services.identity.setUserRoles(party, ['member', 'org_finance']);
  tokens.finance1 = await issue(f1, 'org_finance');
  tokens.finance2 = await issue(f2, 'org_finance');
  for (const [token, device] of [[tokens.finance1, one.device], [tokens.finance2, two.device]] as const) {
    const principal = await app.services.tokens.verifyAccess(token);
    const su = await app.services.stepUp.start(principal);
    stepUps.set(token, (await app.services.stepUp.complete(principal, await device.authenticate(su.options))).stepUpToken);
  }
  freshStepUp = async () => {
    const principal = await app.services.tokens.verifyAccess(tokens.finance1);
    const su = await app.services.stepUp.start(principal);
    const token = (await app.services.stepUp.complete(principal, await one.device.authenticate(su.options))).stepUpToken;
    stepUps.set(tokens.finance1, token);
    return token;
  };
  tokens.otherFinance = await issue(of, 'org_finance');
  tokens.orgStaff = await issue(st, 'org_staff');
  // ₪100,000 paid in, as an approved deposit posts it (T-0614): runs stop at the balance and credit limit (T-0616).
  await app.services.ledger.post({ idempotencyKey: 'fund-inst:settle', kind: 'deposit', effectiveAt: NOW, postings: [{ accountId: await app.services.accounts.systemAccount('partner_settlement', 'ILS'), currency: 'ILS', amountMinor: 10_000_000n }, { accountId: await app.services.accounts.institutionAccount(INST, 'ILS'), currency: 'ILS', amountMinor: -10_000_000n }], metadata: { institutionId: INST } });
}, 60_000);
afterAll(async () => db.close());

describe('POST /institutions/{id}/allowance-runs (TST-INS-003, T-0607)', () => {
  it('previews the members and total without moving money', async () => {
    const s = await schedule(20_000n, 3);
    const r = await runAs(app, tokens.finance1, INST, { scheduleId: s.id, date: '2026-11-10', dryRun: true });
    expect(r).toMatchObject({ status: 200, body: { workflowId: workflowId(s.id, '2026-11-10'), status: 'preview', memberCount: 3, total: { minor: '60000', currency: 'ILS' } } });
    // The preview lists each member it would pay by roster name; its rows add up to its total (T-0610).
    const rows = (r.body as { rows: { memberName: string; amount: { minor: string; currency: string } }[] }).rows;
    expect(rows.map((x) => x.memberName).sort()).toEqual(['Student 0', 'Student 1', 'Student 2']);
    expect(rows.reduce((n, x) => n + BigInt(x.amount.minor), 0n)).toBe(60_000n);
    // A preview needs no step-up; a run does (REQ-AUTH-006).
    expect((await runAs(app, tokens.finance1, INST, { scheduleId: s.id, date: '2026-11-10', dryRun: true }, undefined, '')).status).toBe(200);
    expect((await runAs(app, tokens.finance1, INST, { scheduleId: s.id, date: '2026-11-10', dryRun: false }, undefined, '')).body).toMatchObject({ code: 'STEP_UP_REQUIRED' });
    expect((await runAs(app, tokens.finance1, INST, { scheduleId: s.id, date: '2026-11-10', dryRun: false }, undefined, stepUps.get(tokens.finance2)!)).body).toMatchObject({ code: 'STEP_UP_REQUIRED' });
    expect((await db.query(`select 1 from ops.transfer where kind = 'allowance' and idempotency_key like $1`, [`${workflowId(s.id, '2026-11-10')}:%`])).rowCount).toBe(0);
  });

  it('runs: one settled allowance transfer per member, keyed by the run and the member; a rerun pays nobody twice', async () => {
    const s = await schedule(20_000n, 3);
    const body = { scheduleId: s.id, date: '2026-11-11', dryRun: false };
    const first = await runAs(app, tokens.finance1, INST, body);
    expect(first).toMatchObject({ status: 200, body: { status: 'completed', memberCount: 3, total: { minor: '60000', currency: 'ILS' }, failures: 0 } });
    const wf = workflowId(s.id, '2026-11-11');
    const rows = await db.query<{ idempotency_key: string; to_party_id: string; state: string; amount_minor: string; market: string }>(`select idempotency_key, to_party_id, state, amount_minor::text, market from ops.transfer where kind = 'allowance' and idempotency_key like $1 order by to_party_id`, [`${wf}:%`]);
    expect(rows.rows).toEqual([...s.members].sort().map((m) => ({ idempotency_key: `${wf}:${m}`, to_party_id: m, state: 'settled', amount_minor: '20000', market: 'IL' })));
    const journals = async () => (await db.query<{ n: number }>(`select count(*)::int as n from ledger.journal j join ops.transfer t on t.id = j.transfer_id where t.kind = 'allowance' and t.idempotency_key like $1`, [`${wf}:%`])).rows[0]!.n;
    expect(await journals()).toBe(3);

    expect((await runAs(app, tokens.finance1, INST, body)).body).toMatchObject({ status: 'completed' });
    expect(await journals()).toBe(3);
    // Previewing a date that already ran leaves the run completed (T-0610 found it turned back into a preview).
    await runAs(app, tokens.finance1, INST, { ...body, dryRun: true });
    expect((await db.query<{ status: string }>('select status from org.allowance_run where workflow_id = $1', [wf])).rows[0]!.status).toBe('completed');
    for (const m of s.members) expect((await app.services.accounts.purses(m)).find((p) => p.currency === 'ILS')!.available.minor).toBe(20_000n);
  });

  it('an upper-case schedule id in a run request writes the same keys as a lower-case one (T-2112)', async () => {
    const s = await schedule(20_000n, 2);
    const wf = workflowId(s.id, '2026-11-26');
    const ask = (scheduleId: string) => runAs(app, tokens.finance1, INST, { scheduleId, date: '2026-11-26', dryRun: false });
    expect((await ask(s.id.toUpperCase())).body).toMatchObject({ workflowId: wf, status: 'completed', failures: 0 });
    expect((await ask(s.id)).body).toMatchObject({ workflowId: wf, status: 'completed', failures: 0 });
    const keys = await db.query<{ idempotency_key: string }>(`select idempotency_key from ops.transfer where kind = 'allowance' and idempotency_key ilike $1 order by idempotency_key`, [`${wf}:%`]);
    expect(keys.rows.map((x) => x.idempotency_key)).toEqual(s.members.map((m) => `${wf}:${m}`).sort());
    expect((await db.query('select workflow_id from org.allowance_run where schedule_id = $1', [s.id])).rows).toEqual([{ workflow_id: wf }]);
  });

  it('over ₪5,000 it waits for a second finance member; the requester asking again does not count (REQ-INS-004)', async () => {
    const s = await schedule(300_000n, 2); // ₪6,000
    const body = { scheduleId: s.id, date: '2026-11-12', dryRun: false };
    expect((await runAs(app, tokens.finance1, INST, body)).body).toMatchObject({ status: 'awaiting_second_approval', memberCount: 2, total: { minor: '600000', currency: 'ILS' } });
    expect((await runAs(app, tokens.finance1, INST, body)).body).toMatchObject({ status: 'awaiting_second_approval' });
    expect((await db.query(`select 1 from ops.transfer where kind = 'allowance' and idempotency_key like $1`, [`${workflowId(s.id, '2026-11-12')}:%`])).rowCount).toBe(0);
    expect((await runAs(app, tokens.finance2, INST, body)).body).toMatchObject({ status: 'completed', total: { minor: '600000', currency: 'ILS' }, failures: 0 });
  });

  it.each([['ILS', 500_000n], ['USD', 125_000n]] as const)('on the ledger rail in %s: at the value and just below it one finance member is enough, just above it two; the preview and the waiting run say so (T-2331)', async (currency, value) => {
    if (currency === 'USD') {
      const s = app.services;
      await s.ledger.post({ idempotencyKey: 'fund-inst-usd:settle', kind: 'deposit', effectiveAt: NOW, postings: [{ accountId: await s.accounts.systemAccount('partner_settlement', 'USD'), currency, amountMinor: 1_000_000n }, { accountId: await s.accounts.institutionAccount(INST, 'USD'), currency, amountMinor: -1_000_000n }], metadata: { institutionId: INST } });
    }
    for (const [minor, second] of [[value - 1n, false], [value, false], [value + 1n, true]] as const) {
      const s = await schedule(minor, 1);
      await db.query('update org.allowance_schedule set currency = $2 where id = $1', [s.id, currency]);
      const body = { scheduleId: s.id, date: '2026-11-13', dryRun: false };
      const said = { needsSecondApproval: second, secondApprovalAbove: { minor: `${value}`, currency } };
      const total = { minor: `${minor}`, currency };
      expect((await runAs(app, tokens.finance1, INST, { ...body, dryRun: true })).body, `${minor}`).toMatchObject({ status: 'preview', rail: 'ledger', total, ...said });
      const asked = (await runAs(app, tokens.finance1, INST, body)).body;
      const transfers = async () => (await db.query(`select 1 from ops.transfer where idempotency_key like $1`, [`${workflowId(s.id, '2026-11-13')}:%`])).rowCount;
      if (second) {
        expect(asked).toMatchObject({ status: 'awaiting_second_approval', total, ...said });
        expect(await transfers()).toBe(0);
      }
      const done = second ? (await runAs(app, tokens.finance2, INST, body)).body : asked;
      expect(done, `${minor}`).toMatchObject({ status: 'completed', total, failures: 0 });
      // A run that has started waits for nobody.
      for (const field of ['needsSecondApproval', 'secondApprovalAbove']) expect(done).not.toHaveProperty(field);
      expect(await transfers()).toBe(1);
    }
  });

  it('the step-up, role, flag, schedule and once answers come before the comparison of the numbers (T-2332)', async () => {
    const s = await schedule(20_000n, 1);
    const body = { scheduleId: s.id, date: '2026-11-27', dryRun: false, expected: { memberCount: 9, total: { minor: '9', currency: 'USD' } } };
    expect((await runAs(app, tokens.finance1, INST, body, undefined, '')).body).toMatchObject({ code: 'STEP_UP_REQUIRED' });
    expect((await runAs(app, tokens.orgStaff, INST, body)).body).toMatchObject({ code: 'FORBIDDEN' });
    expect((await runAs(off, tokens.finance1, INST, body)).body).toMatchObject({ code: 'FEATURE_OFF' });
    expect((await runAs(app, tokens.otherFinance, OTHER, body)).body).toMatchObject({ code: 'NOT_FOUND' });
    expect(await runAs(app, tokens.finance1, INST, body)).toMatchObject({ status: 409, body: { reason: 'run_changed', current: { memberCount: 1, total: { minor: '20000', currency: 'ILS' } } } });
    await db.query(`update org.allowance_schedule set cadence = 'once' where id = $1`, [s.id]);
    expect((await runAs(app, tokens.finance1, INST, { scheduleId: s.id, date: '2026-11-26', dryRun: false })).body).toMatchObject({ status: 'completed' });
    expect(await runAs(app, tokens.finance1, INST, body)).toMatchObject({ status: 409, body: { reason: 'schedule_already_ran' } });
    await db.query('update org.allowance_schedule set active = false where id = $1', [s.id]);
    expect(await runAs(app, tokens.finance1, INST, body)).toMatchObject({ status: 422, body: { detail: 'Schedule is not active' } });
  });

  it('answers FEATURE_OFF while institutions.money is off', async () => {
    const s = await schedule(20_000n, 1);
    expect((await runAs(off, tokens.finance1, INST, { scheduleId: s.id, date: '2026-11-13', dryRun: true })).body).toMatchObject({ code: 'FEATURE_OFF' });
  });

  it('is for this institution\'s finance staff only; another institution\'s schedule is not found; the body is validated', async () => {
    const s = await schedule(20_000n, 1);
    const body = { scheduleId: s.id, date: '2026-11-14', dryRun: true };
    expect((await runAs(app, tokens.orgStaff, INST, body)).body).toMatchObject({ code: 'FORBIDDEN' });
    expect((await runAs(app, tokens.otherFinance, INST, body)).body).toMatchObject({ code: 'FORBIDDEN' });
    expect((await runAs(app, tokens.otherFinance, OTHER, body)).body).toMatchObject({ code: 'NOT_FOUND' });
    expect((await runAs(app, tokens.finance1, INST, { ...body, date: '2026-02-30' })).body).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect((await runAs(app, tokens.finance1, INST, { ...body, scheduleId: 'nope' })).body).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect((await runAs(app, tokens.finance1, INST, { scheduleId: s.id, date: '2026-11-14' })).body).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect((await runAs(app, tokens.finance1, INST, body, 'short')).body).toMatchObject({ status: 422 });
  });
});

const read = (a: App, token: string, path: string) => dispatch(a, { method: 'GET', url: `/v1${path}`, headers: { authorization: `Bearer ${token}` }, rawBody: '', now: NOW });
type RunItem = { workflowId: string; status: string; total: { minor: string }; paidTotal: { minor: string }; paid: number; failed: number; requestedBy?: { displayName: string }; approvedBy: { displayName: string }[] };

describe('GET allowance schedules and runs (T-0609, TST-INS-003, TST-INS-004)', () => {
  it('lists active schedules with cohort and next date; a run moves the next date a week on', async () => {
    const s = await schedule(20_000n, 2);
    const list = async () => ((await read(app, tokens.orgStaff, `/institutions/${INST}/allowance-schedules`)).body as { items: { id: string; cohort: unknown; nextDate?: string; amount: unknown; cadence: string }[] }).items.find((x) => x.id === s.id);
    expect(await list()).toEqual({ id: s.id, name: 'Weekly', amount: { minor: '20000', currency: 'ILS' }, cadence: 'weekly', cohort: { kind: 'listed', memberCount: 2 }, rail: 'ledger', nextDate: '2026-11-10' });
    await runAs(app, tokens.finance1, INST, { scheduleId: s.id, date: '2026-11-15', dryRun: true });
    expect((await list())!.nextDate).toBe('2026-11-10');
    await runAs(app, tokens.finance1, INST, { scheduleId: s.id, date: '2026-11-15', dryRun: false });
    expect((await list())!.nextDate).toBe('2026-11-22');
  });

  it('a completed run shows its totals equal to its journals, and who asked and approved by display name only', async () => {
    const s = await schedule(20_000n, 2);
    await runAs(app, tokens.finance1, INST, { scheduleId: s.id, date: '2026-11-20', dryRun: false });
    const wf = workflowId(s.id, '2026-11-20');
    const res = await read(app, tokens.finance2, `/institutions/${INST}/allowance-runs`);
    const run = (res.body as { items: RunItem[] }).items.find((x) => x.workflowId === wf)!;
    const journals = await db.query<{ total: string }>(`select coalesce(sum(p.amount_minor), 0)::text as total from ledger.journal j join ops.transfer t on t.id = j.transfer_id join ledger.posting p on p.journal_id = j.id where t.kind = 'allowance' and t.idempotency_key like $1 and p.amount_minor > 0`, [`${wf}:%`]);
    expect(BigInt(run.paidTotal.minor)).toBe(BigInt(journals.rows[0]!.total));
    expect(BigInt(run.total.minor)).toBe(40_000n);
    expect(run).toMatchObject({ status: 'completed', paid: 2, failed: 0, requestedBy: { displayName: 'Finance •••• 0001' }, approvedBy: [{ displayName: 'Finance •••• 0001' }] });
    const text = JSON.stringify(res.body);
    for (const secret of [F1, F2, '+972501230001']) expect(text).not.toContain(secret);
  });

  it('a run waiting for its second approver lists its first approver and has paid nothing', async () => {
    const s = await schedule(300_000n, 2);
    await runAs(app, tokens.finance1, INST, { scheduleId: s.id, date: '2026-11-21', dryRun: false });
    const items = ((await read(app, tokens.finance1, `/institutions/${INST}/allowance-runs`)).body as { items: RunItem[] }).items;
    expect(items.find((x) => x.workflowId === workflowId(s.id, '2026-11-21'))).toMatchObject({ status: 'awaiting_second_approval', total: { minor: '600000' }, paidTotal: { minor: '0' }, paid: 0, requestedBy: { displayName: 'Finance •••• 0001' }, approvedBy: [{ displayName: 'Finance •••• 0001' }] });
    await runAs(app, tokens.finance2, INST, { scheduleId: s.id, date: '2026-11-21', dryRun: false });
    const after = ((await read(app, tokens.finance1, `/institutions/${INST}/allowance-runs`)).body as { items: RunItem[] }).items.find((x) => x.workflowId === workflowId(s.id, '2026-11-21'))!;
    expect(after).toMatchObject({ status: 'completed', paidTotal: { minor: '600000' }, approvedBy: [{ displayName: 'Finance •••• 0001' }, { displayName: 'Finance •••• 0002' }] });
    const asSecond = ((await read(app, tokens.finance2, `/institutions/${INST}/allowance-runs`)).body as { items: (RunItem & { requestedByMe: boolean })[] }).items.find((x) => x.workflowId === workflowId(s.id, '2026-11-21'))!;
    expect([after, asSecond].map((x) => (x as RunItem & { requestedByMe: boolean }).requestedByMe)).toEqual([true, false]);
  });

  it("another institution's staff get 404, a member 403, and with institutions.money off FEATURE_OFF", async () => {
    for (const path of ['allowance-schedules', 'allowance-runs']) {
      expect((await read(app, tokens.otherFinance, `/institutions/${INST}/${path}`)).status).toBe(404);
      expect((await read(off, tokens.finance1, `/institutions/${INST}/${path}`)).body).toMatchObject({ code: 'FEATURE_OFF' });
    }
    const member = (await app.services.tokens.issue({ partyId: await signedUp(app.services.identity, uuidv7()), deviceId: 'web', roles: ['member'] })).accessToken;
    expect((await read(app, member, `/institutions/${INST}/allowance-runs`)).status).toBe(403);
  });

  it('next dates: a month on clamps to the month end; a one-off that ran has none; an old weekly is due today', () => {
    expect(nextRunDate('monthly', '2027-01-31', '2027-01-31')).toBe('2027-02-28');
    expect(nextRunDate('monthly', '2028-01-31', '2028-01-31')).toBe('2028-02-29');
    expect(nextRunDate('once', '2026-11-01', '2026-11-10')).toBeUndefined();
    expect(nextRunDate('once', undefined, '2026-11-10')).toBe('2026-11-10');
    expect(nextRunDate('weekly', '2026-10-01', '2026-11-10')).toBe('2026-11-10');
  });
});

const weekly = (minor: string, cohort: unknown = { kind: 'all' }) => ({ name: 'Shiur Alef weekly', amount: { minor, currency: 'ILS' }, cadence: 'weekly', cohort });

describe('POST /institutions/{id}/allowance-schedules (TST-INS-003 schedule rows, T-0627)', () => {
  const create = (token: string, body: unknown, key = `sched-${uuidv7()}`, institution = INST) =>
    dispatch(app, { method: 'POST', url: `/v1/institutions/${institution}/allowance-schedules`, headers: { authorization: `Bearer ${token}`, 'idempotency-key': key, 'x-step-up': stepUps.get(token) ?? '' }, rawBody: JSON.stringify(body), now: NOW });
  /** A roster member of `institution` in `status`, with a party once they joined. */
  const member = async (status: 'active' | 'verified' | 'invited', institution = INST): Promise<string> => {
    const id = uuidv7();
    await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Student', $3, $4)`, [id, institution, status === 'invited' ? null : uuidv7(), status]);
    return id;
  };

  it('staff who are not finance get 403; another institution\'s finance gets 404; with institutions.money off FEATURE_OFF', async () => {
    tokens.orgStaff ||= (await app.services.tokens.issue({ partyId: await signedUp(app.services.identity, ST, ['org_staff']), deviceId: 'web', roles: ['org_staff'] })).accessToken;
    expect((await create(tokens.orgStaff, weekly('10000'))).status).toBe(403);
    expect((await create(tokens.otherFinance, weekly('10000'))).status).toBe(404);
    const offRes = await dispatch(off, { method: 'POST', url: `/v1/institutions/${INST}/allowance-schedules`, headers: { authorization: `Bearer ${tokens.finance1}`, 'idempotency-key': 'sched-off-1' }, rawBody: JSON.stringify(weekly('10000')), now: NOW });
    expect(offRes.body).toMatchObject({ code: 'FEATURE_OFF' });
    expect((await create(tokens.finance1, weekly('10000'), 'short')).status).toBe(422);
  });

  it('an amount of 0, or more than ₪10,000.00 a member, answers 422, as do the wrong currency and an unknown cadence', async () => {
    for (const minor of ['0', '1000001', '-5', '12.5']) expect((await create(tokens.finance1, weekly(minor))).status, minor).toBe(422);
    expect((await create(tokens.finance1, { ...weekly('10000'), amount: { minor: '10000', currency: 'USD' } })).status).toBe(422);
    expect((await create(tokens.finance1, { ...weekly('10000'), cadence: 'daily' })).status).toBe(422);
    expect((await create(tokens.finance1, { ...weekly('10000'), name: ' ' })).status).toBe(422);
    expect((await create(tokens.finance1, weekly('1000000'))).status).toBe(201);
  });

  it('a cohort naming a member who is not active, or of another institution, answers 422 and names them', async () => {
    const active = await member('active');
    for (const other of [await member('verified'), await member('invited'), await member('active', OTHER), uuidv7()]) {
      const r = await create(tokens.finance1, weekly('10000', { kind: 'listed', memberIds: [active, other] }));
      expect(r.status).toBe(422);
      expect(r.body).toMatchObject({ code: 'VALIDATION_FAILED', notActive: [other] });
    }
    expect((await create(tokens.finance1, weekly('10000', { kind: 'listed', memberIds: [] }))).status).toBe(422);
    expect((await create(tokens.finance1, weekly('10000', { kind: 'listed', memberIds: [active, active] }))).status).toBe(422);
  });

  it('a retried key answers the same schedule; the key with a different body is a conflict', async () => {
    const [a, b] = [await member('active'), await member('active')];
    const body = { name: 'Two students', amount: { minor: '25000', currency: 'ILS' }, cadence: 'monthly', cohort: { kind: 'listed', memberIds: [a, b] } };
    const first = await create(tokens.finance1, body, 'sched-retry-1');
    expect(first.status).toBe(201);
    expect(first.body).toEqual({ id: expect.any(String), name: 'Two students', amount: { minor: '25000', currency: 'ILS' }, cadence: 'monthly', cohort: { kind: 'listed', memberCount: 2 }, rail: 'ledger', nextDate: '2026-11-10' });
    // The same members in another order are the same request.
    const again = await create(tokens.finance1, { ...body, cohort: { kind: 'listed', memberIds: [b, a] } }, 'sched-retry-1');
    expect(again.body).toEqual(first.body);
    expect((await create(tokens.finance1, { ...body, name: 'Something else' }, 'sched-retry-1')).body).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    const id = (first.body as { id: string }).id;
    expect((await db.query<{ n: number }>('select count(*)::int as n from org.allowance_schedule where id = $1', [id])).rows[0]!.n).toBe(1);
    const stored = await db.query<{ member_filter: string[]; created_by: string }>('select member_filter, created_by from org.allowance_schedule where id = $1', [id]);
    expect(stored.rows[0]!.created_by).toBe(F1);
    expect(stored.rows[0]!.member_filter).toHaveLength(2);
  });

  it('the new schedule lists with its next date, and a preview of it pays every active member', async () => {
    const r = await create(tokens.finance2, { name: 'Everyone, once', amount: { minor: '5000', currency: 'ILS' }, cadence: 'once', cohort: { kind: 'all' } });
    const made = r.body as { id: string; cohort: { memberCount: number } };
    const listed = await dispatch(app, { method: 'GET', url: `/v1/institutions/${INST}/allowance-schedules`, headers: { authorization: `Bearer ${tokens.finance1}` }, rawBody: '', now: NOW });
    expect((listed.body as { items: unknown[] }).items).toContainEqual({ ...made, cohort: { kind: 'all', memberCount: made.cohort.memberCount }, nextDate: '2026-11-10' });
    const active = (await db.query<{ n: number }>(`select count(*)::int as n from org.member where institution_id = $1 and status = 'active' and member_party_id is not null`, [INST])).rows[0]!.n;
    expect(made.cohort.memberCount).toBe(active);
  });
});

describe('a schedule carries a step-up (T-1886, REQ-AUTH-006)', () => {
  const create = (o: { token?: string; stepUp?: string; key?: string; now?: Date; on?: App; institution?: string } = {}) => {
    const token = o.token ?? tokens.finance1;
    return dispatch(o.on ?? app, { method: 'POST', url: `/v1/institutions/${o.institution ?? INST}/allowance-schedules`, headers: { authorization: `Bearer ${token}`, 'idempotency-key': o.key ?? `sched-${uuidv7()}`, ...(o.stepUp === undefined ? {} : { 'x-step-up': o.stepUp }) }, rawBody: JSON.stringify(weekly('10000')), now: o.now ?? NOW });
  };
  const rows = async () => ({
    schedules: (await db.query('select * from org.allowance_schedule order by id')).rows,
    requests: (await db.query('select * from org.allowance_schedule_request order by idempotency_key')).rows,
  });
  const refused = { status: 401, body: { code: 'STEP_UP_REQUIRED' } };

  it('none, a stale one and another session\'s are 401 with no schedule and no request row; a fresh one creates it, and its replay answers the same schedule', async () => {
    const own = stepUps.get(tokens.finance1)!;
    const untouched = await rows();
    expect(await create({ key: 'sched-su-1' })).toMatchObject(refused);
    expect(await create({ key: 'sched-su-1', stepUp: stepUps.get(tokens.finance2)! })).toMatchObject(refused);
    expect(await create({ key: 'sched-su-1', stepUp: own, now: new Date(NOW.getTime() + 5 * 60_000 + 1) })).toMatchObject(refused);
    expect(await rows()).toEqual(untouched);

    // The stale attempt drops the session's step-up, so a new one is taken.
    const fresh = await freshStepUp();
    const made = await create({ key: 'sched-su-1', stepUp: fresh });
    expect(made.status).toBe(201);
    const after = await rows();
    expect(after.schedules).toHaveLength(untouched.schedules.length + 1);
    expect(await create({ key: 'sched-su-1' })).toMatchObject(refused);
    expect((await create({ key: 'sched-su-1', stepUp: fresh })).body).toEqual(made.body);
    expect(await rows()).toEqual(after);
  });

  it('the role, institution and flag answers come before the step-up answer', async () => {
    tokens.orgStaff ||= (await app.services.tokens.issue({ partyId: ST, deviceId: 'web', roles: ['org_staff'] })).accessToken;
    expect((await create({ token: tokens.orgStaff })).status).toBe(403);
    expect((await create({ institution: OTHER })).status).toBe(404);
    expect((await create({ on: off })).body).toMatchObject({ code: 'FEATURE_OFF' });
  });
});

// TST-INS-003 on the per-diem rail (T-1288, REQ-INS-029): no ledger headroom refusal, the preview marks who has no per-diem account, a run
// reports its pending payments. A separate app over the same database, with the member-account simulator bound and `wallet.perDiem` on.
describe('allowance runs on the per-diem rail (T-1288, TST-INS-003, REQ-INS-029)', () => {
  const PD_DATE = '2026-12-10';
  const sim = new MemberAccountSimulator(fixedClock('2026-12-01T00:00:00Z'));
  let pd: App;
  let pdHost: SimulatorHost;
  let pdFinance = '';
  let pdStepUp = '';
  let pdN = 0;
  let pdFinanceParty = '';
  let pdFlags: StaticFlags;

  const runPd = async (institution: string, body: unknown, stepUp = pdStepUp) =>
    dispatch(pd, { method: 'POST', url: `/v1/institutions/${institution}/allowance-runs`, headers: { authorization: `Bearer ${pdFinance}`, 'idempotency-key': `run-${uuidv7()}`, 'x-step-up': stepUp }, rawBody: await asPlanned(body), now: NOW });
  const listPd = async (institution: string) => ((await read(pd, pdFinance, `/institutions/${institution}/allowance-runs`)).body as { items: (RunItem & { pending: number })[] }).items;

  /** An institution whose finance staff is the PD finance member; `own` banks in its own master (a per-diem home), otherwise the ledger rail. */
  async function institution(own: boolean): Promise<{ id: string; home: string }> {
    pdN += 1;
    const id = uuidv7(NOW);
    await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Per Diem', 'IL')`, [id]);
    await decideKyb(db, id);
    let home = '';
    if (own) {
      await pd.services.usBanking.link(id, uuidv7(NOW), { holder: 'institution', usEntity: { legalName: `ent_ok Friends ${pdN}`, ein: '12-3456789' } }, `pd-link-${pdN}-0001`, '198.51.100.4', NOW);
      const ref = (await pd.services.usBanking.account(id))!.ref!;
      await pd.services.usBanking.onProviderApplication(ref, pdHost.simulators['institution-banking'].decide(ref), NOW);
      home = `h:${ref}`;
      sim.fundHome(home, money(100_000n, 'USD'));
    }
    await db.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'finance') on conflict (party_id) do update set institution_id = excluded.institution_id`, [pdFinanceParty, id]);
    return { id, home };
  }

  async function pdSchedule(inst: { id: string; home: string }, currency: 'USD' | 'ILS', withAccount: boolean[]): Promise<{ id: string; parties: string[] }> {
    const id = uuidv7();
    const parties: string[] = [];
    for (const [i, has] of withAccount.entries()) {
      const party = uuidv7(NOW);
      parties.push(party);
      const enrolment = uuidv7(NOW);
      await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, $3, $4, 'active')`, [enrolment, inst.id, `Pupil ${i}`, party]);
      if (has) {
        pdN += 1;
        const opened = await sim.openAccount({ subjectId: enrolment, homeRef: inst.home, owner: { firstName: 'Test', lastName: 'Owner', email: 'owner@example.test', mobile: `+1415558${String(1000 + pdN)}` } }, `open-${enrolment}`);
        if (!('accountRef' in opened)) throw new Error('no account');
        await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolment, provider: 'simulator', externalId: opened.accountRef });
      }
    }
    await db.query(`insert into org.allowance_schedule (id, institution_id, name, amount_minor, currency, cadence, member_filter, created_by) values ($1, $2, 'Per diem', 2500, $3, 'weekly', $4, $5)`, [id, inst.id, currency, JSON.stringify(parties), uuidv7()]);
    return { id, parties };
  }

  beforeAll(async () => {
    pdHost = new SimulatorHost();
    pdHost.registry.register('member-account', 'simulator', () => sim);
    pdHost.registry.bind({ capability: 'member-account', market: 'IL', provider: 'simulator', mode: 'sandbox' });
    const signingKey = await generateSigningKey();
    pd = createApp({ db, registry: pdHost.registry, market: 'IL', signingKey, issuer: 'https://api.zuz.example', clock: () => NOW, flags: (pdFlags = new StaticFlags(undefined, { 'institutions.money': true, 'wallet.perDiem': true, 'institutions.usBanking': true })) });
    const one = await signUp(pd, '+972501230091');
    pdFinanceParty = one.partyId;
    await pd.services.identity.setUserRoles(pdFinanceParty, ['member', 'org_finance']);
    pdFinance = (await pd.services.tokens.issue({ partyId: pdFinanceParty, deviceId: 'web', roles: ['org_finance'] })).accessToken;
    const principal = await pd.services.tokens.verifyAccess(pdFinance);
    const su = await pd.services.stepUp.start(principal);
    pdStepUp = (await pd.services.stepUp.complete(principal, await one.device.authenticate(su.options))).stepUpToken;
  }, 60_000);

  it('a per-diem institution with no ledger balance or credit: the dry run answers 200 with the rail and who has no per-diem; the run answers 200 with one failure', async () => {
    const inst = await institution(true);
    const s = await pdSchedule(inst, 'USD', [true, false]);
    const dry = await runPd(inst.id, { scheduleId: s.id, date: PD_DATE, dryRun: true });
    expect(dry).toMatchObject({ status: 200, body: { status: 'preview', rail: 'per_diem', memberCount: 2, total: { minor: '5000', currency: 'USD' } } });
    const rows = (dry.body as { rows: { memberName: string; hasPerDiem: boolean }[] }).rows;
    expect(rows.map((x) => [x.memberName, x.hasPerDiem]).sort()).toEqual([['Pupil 0', true], ['Pupil 1', false]]);
    const done = await runPd(inst.id, { scheduleId: s.id, date: PD_DATE, dryRun: false });
    expect(done).toMatchObject({ status: 200, body: { rail: 'per_diem', memberCount: 2, failures: 1 } });
    expect(done.body).not.toHaveProperty('pending');
    const wf = workflowId(s.id, PD_DATE);
    const pays = await db.query<{ member_party_id: string; status: string; error: string | null }>('select member_party_id, status, error from org.allowance_payment where workflow_id = $1', [wf]);
    expect(Object.fromEntries(pays.rows.map((x) => [x.member_party_id, [x.status, x.error]]))).toEqual({ [s.parties[0]!]: ['paid', null], [s.parties[1]!]: ['failed', 'no_per_diem_account'] });
    // The listing counts paid and failed; nothing pending; paidTotal has no ledger journal behind it on this rail.
    expect((await listPd(inst.id)).find((x) => x.workflowId === wf)).toMatchObject({ paid: 1, failed: 1, pending: 0 });
  });

  it('just below and at $1,250.00 one finance member is enough; just above it the bank is asked for nothing until a second one approves (T-2331, TST-INS-004, TST-INS-029)', async () => {
    const inst = await institution(true);
    sim.fundHome(inst.home, money(1_000_000n, 'USD'));
    const two = await signUp(pd, '+972501230092');
    await pd.services.identity.setUserRoles(two.partyId, ['member', 'org_finance']);
    await db.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'finance')`, [two.partyId, inst.id]);
    const token = (await pd.services.tokens.issue({ partyId: two.partyId, deviceId: 'web', roles: ['org_finance'] })).accessToken;
    const principal = await pd.services.tokens.verifyAccess(token);
    const stepUp = (await pd.services.stepUp.complete(principal, await two.device.authenticate((await pd.services.stepUp.start(principal)).options))).stepUpToken;
    const pay = vi.spyOn(sim, 'move');
    try {
      for (const [minor, second] of [[124_999n, false], [125_000n, false], [125_001n, true]] as const) {
        pay.mockClear();
        const s = await pdSchedule(inst, 'USD', [true]);
        await db.query('update org.allowance_schedule set amount_minor = $2 where id = $1', [s.id, minor.toString()]);
        const body = { scheduleId: s.id, date: PD_DATE, dryRun: false };
        const said = { rail: 'per_diem', total: { minor: `${minor}`, currency: 'USD' }, needsSecondApproval: second, secondApprovalAbove: { minor: '125000', currency: 'USD' } };
        expect((await runPd(inst.id, { ...body, dryRun: true })).body, `${minor}`).toMatchObject({ status: 'preview', ...said });
        let done = (await runPd(inst.id, body)).body;
        if (second) {
          expect(done).toMatchObject({ status: 'awaiting_second_approval', ...said });
          expect((await runPd(inst.id, body)).body).toMatchObject({ status: 'awaiting_second_approval' });
          expect(pay).not.toHaveBeenCalled();
          expect((await db.query('select 1 from org.allowance_payment where workflow_id = $1', [workflowId(s.id, PD_DATE)])).rowCount).toBe(0);
          done = (await runAs(pd, token, inst.id, body, undefined, stepUp)).body;
        }
        expect(done, `${minor}`).toMatchObject({ status: 'completed', rail: 'per_diem', failures: 0, total: { minor: `${minor}`, currency: 'USD' } });
        expect(pay).toHaveBeenCalledTimes(1);
      }
    } finally {
      pay.mockRestore();
    }
  });

  it('the preview, the run, the schedule and the dashboard count the same people: active, and verified with an account (T-2304)', async () => {
    const inst = await institution(true);
    const s = await pdSchedule(inst, 'USD', [true, false, true, false]);
    // Pupil 0 is active with an account, 1 active without, 2 verified with, 3 verified without.
    await db.query(`update org.member set status = 'verified' where institution_id = $1 and member_name in ('Pupil 2', 'Pupil 3')`, [inst.id]);
    const all = uuidv7();
    await db.query(`insert into org.allowance_schedule (id, institution_id, name, amount_minor, currency, cadence, member_filter, created_by) values ($1, $2, 'Everyone', 2500, 'USD', 'weekly', '[]', $3)`, [all, inst.id, uuidv7()]);
    const schedules = ((await read(pd, pdFinance, `/institutions/${inst.id}/allowance-schedules`)).body as { items: { id: string; rail: string; cohort: { memberCount: number } }[] }).items;
    const upcoming = ((await read(pd, pdFinance, `/institutions/${inst.id}/dashboard`)).body as { upcomingRuns: { scheduleId: string; rail: string; memberCount: number }[] }).upcomingRuns;
    expect([...schedules, ...upcoming].map((x) => x.rail)).toEqual(['per_diem', 'per_diem', 'per_diem', 'per_diem']);
    for (const id of [s.id, all]) {
      const dry = (await runPd(inst.id, { scheduleId: id, date: PD_DATE, dryRun: true })).body as { memberCount: number; total: { minor: string }; rows: { memberName: string }[] };
      expect(dry.rows.map((x) => x.memberName).sort()).toEqual(['Pupil 0', 'Pupil 1', 'Pupil 2']);
      expect(BigInt(dry.total.minor)).toBe(7_500n);
      const ran = (await runPd(inst.id, { scheduleId: id, date: PD_DATE, dryRun: false, expected: { memberCount: dry.memberCount, total: dry.total } })).body as { memberCount: number; failures: number };
      expect(ran.failures).toBe(1);
      const counts = [dry.memberCount, ran.memberCount, schedules.find((x) => x.id === id)!.cohort.memberCount, upcoming.find((x) => x.scheduleId === id)!.memberCount];
      expect(counts).toEqual([3, 3, 3, 3]);
    }
    // A member who becomes payable now is not added to a date that ran.
    await db.query(`update org.member set status = 'active' where institution_id = $1 and member_name = 'Pupil 3'`, [inst.id]);
    expect((await runPd(inst.id, { scheduleId: all, date: PD_DATE, dryRun: false, expected: { memberCount: 3, total: { minor: '7500', currency: 'USD' } } })).body).toMatchObject({ memberCount: 3 });
    expect((await db.query('select 1 from org.allowance_payment where workflow_id = $1', [workflowId(all, PD_DATE)])).rowCount).toBe(3);
  });

  it('a listed cohort can name a verified member with an account; any other member that is not active is refused by id (T-2304)', async () => {
    const inst = await institution(true);
    await pdSchedule(inst, 'USD', [true, true, false, true, true]);
    const ids = (await db.query<{ id: string }>('select id from org.member where institution_id = $1 order by member_name', [inst.id])).rows.map((x) => x.id) as [string, string, string, string, string];
    for (const [i, status] of [[1, 'verified'], [2, 'verified'], [3, 'invited'], [4, 'removed']] as const) await db.query('update org.member set status = $2 where id = $1', [ids[i], status]);
    const make = (memberIds: string[]) =>
      dispatch(pd, { method: 'POST', url: `/v1/institutions/${inst.id}/allowance-schedules`, headers: { authorization: `Bearer ${pdFinance}`, 'idempotency-key': `sched-${uuidv7()}`, 'x-step-up': pdStepUp }, rawBody: JSON.stringify({ name: 'Listed', amount: { minor: '2500', currency: 'ILS' }, cadence: 'weekly', cohort: { kind: 'listed', memberIds } }), now: NOW });
    expect(await make([ids[0], ids[1]])).toMatchObject({ status: 201, body: { rail: 'per_diem', cohort: { kind: 'listed', memberCount: 2 } } });
    for (const other of [ids[2], ids[3], ids[4]]) expect(await make([ids[0], ids[1], other])).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED', notActive: [other], detail: 'Every listed member must be one this schedule can pay' } });
  });

  it('an ILS schedule on the per-diem rail is refused 422 on the dry run and on the run, and no approval is asked for', async () => {
    const inst = await institution(true);
    const s = await pdSchedule(inst, 'ILS', [true, true]);
    for (const dryRun of [true, false]) expect(await runPd(inst.id, { scheduleId: s.id, date: PD_DATE, dryRun })).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED' } });
    expect((await db.query(`select 1 from ops.approval_request where kind = 'allowance_run' and subject = $1`, [workflowId(s.id, PD_DATE)])).rowCount).toBe(0);
  });

  it('a start that KYB refused after the approval: more people above the limit wait for a second person, and the bank is not asked (T-2333, TST-INS-029, TST-INS-004)', async () => {
    const inst = await institution(true);
    const s = await pdSchedule(inst, 'USD', [true, true, true]);
    const wf = workflowId(s.id, PD_DATE);
    const cohort = (parties: string[]) => db.query('update org.allowance_schedule set amount_minor = 62500, member_filter = $2::jsonb where id = $1', [s.id, JSON.stringify(parties)]);
    await cohort(s.parties.slice(0, 2)); // $1,250.00: one person
    const gate = vi.spyOn(pd.services.kybGate, 'require').mockRejectedValueOnce(new DomainError('FORBIDDEN', 'KYB is not approved'));
    expect(await runPd(inst.id, { scheduleId: s.id, date: PD_DATE, dryRun: false })).toMatchObject({ status: 403 });
    gate.mockRestore();
    expect(await pd.services.approvals.find('allowance_run', wf)).toMatchObject({ status: 'approved', required: 1 });
    await cohort(s.parties);
    expect((await runPd(inst.id, { scheduleId: s.id, date: PD_DATE, dryRun: false })).body).toMatchObject({ status: 'awaiting_second_approval', memberCount: 3, total: { minor: '187500' } });
    expect((await db.query('select 1 from ops.transfer where idempotency_key like $1', [`${wf}:%`])).rowCount).toBe(0);
  });

  it('a run with one paid and one pending bank leg ends running with pending: 1; paidTotal is exactly the paid payment, none of the pending one', async () => {
    const inst = await institution(true);
    const s = await pdSchedule(inst, 'USD', [true, true]);
    const wf = workflowId(s.id, PD_DATE);
    sim.pendingPayment(`${wf}:${s.parties[1]!}`);
    const r = await runPd(inst.id, { scheduleId: s.id, date: PD_DATE, dryRun: false });
    expect(r).toMatchObject({ status: 200, body: { status: 'running', rail: 'per_diem', pending: 1, failures: 0, total: { minor: '2500', currency: 'USD' } } });
    const item = (await listPd(inst.id)).find((x) => x.workflowId === wf)!;
    expect(item).toMatchObject({ status: 'running', paid: 1, failed: 0, pending: 1 });
    expect(BigInt(item.paidTotal.minor)).toBe(2_500n);
  });

  it('a ledger institution with no headroom still answers 422 INSUFFICIENT_FUNDS on the dry run, with the rail on the ledger answer', async () => {
    const inst = await institution(false);
    const s = await pdSchedule(inst, 'ILS', [false]);
    expect(await runPd(inst.id, { scheduleId: s.id, date: PD_DATE, dryRun: true })).toMatchObject({ status: 422, body: { code: 'INSUFFICIENT_FUNDS' } });
    // A run with other numbers says so before the balance is looked at (T-2332).
    const ask = (memberCount: number) => runPd(inst.id, { scheduleId: s.id, date: PD_DATE, dryRun: false, expected: { memberCount, total: { minor: '2500', currency: 'ILS' } } });
    expect(await ask(2)).toMatchObject({ status: 409, body: { reason: 'run_changed' } });
    expect(await ask(1)).toMatchObject({ status: 422, body: { code: 'INSUFFICIENT_FUNDS' } });
  });

  it('on the ledger rail a funded institution answers rail: ledger, with no hasPerDiem on its rows and no pending on the run', async () => {
    const s = await schedule(20_000n, 2);
    const dry = await runAs(app, tokens.finance1, INST, { scheduleId: s.id, date: '2026-11-25', dryRun: true });
    expect(dry.body).toMatchObject({ status: 'preview' });
    expect(dry.body).toMatchObject({ rail: 'ledger' });
    for (const row of (dry.body as { rows: object[] }).rows) expect(row).not.toHaveProperty('hasPerDiem');
    const done = await runAs(app, tokens.finance1, INST, { scheduleId: s.id, date: '2026-11-25', dryRun: false });
    expect(done.body).toMatchObject({ status: 'completed', failures: 0 });
    expect(done.body).not.toHaveProperty('pending');
    expect((await read(app, tokens.finance1, `/institutions/${INST}/allowance-runs`)).body).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ workflowId: workflowId(s.id, '2026-11-25'), pending: 0 })]) });
  });

  // T-2332: a run names the count and total its preview showed, and pays that list or nobody.
  describe.each(['ledger', 'per_diem'] as const)('a run pays what its preview showed, on the %s rail (T-2332, TST-INS-003, TST-INS-029)', (rail) => {
    const own = rail === 'per_diem';
    const currency = own ? ('USD' as const) : ('ILS' as const);
    const each = own ? 2_500n : 20_000n;
    let inst = { id: '', home: '' };
    let sent: { mock: { calls: unknown[][] }; mockRestore(): void };
    let second = { token: '', stepUp: '' };
    beforeAll(async () => {
      if (!own) {
        inst = { id: INST, home: '' };
        second = { token: tokens.finance2, stepUp: stepUps.get(tokens.finance2)! };
        sent = vi.spyOn(app.services.ledger, 'postNoOverdraft');
        return;
      }
      inst = await institution(true);
      sim.fundHome(inst.home, money(1_000_000n, 'USD'));
      const two = await signUp(pd, '+972501230093');
      await pd.services.identity.setUserRoles(two.partyId, ['member', 'org_finance']);
      await db.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'finance')`, [two.partyId, inst.id]);
      const token = (await pd.services.tokens.issue({ partyId: two.partyId, deviceId: 'web', roles: ['org_finance'] })).accessToken;
      const principal = await pd.services.tokens.verifyAccess(token);
      second = { token, stepUp: (await pd.services.stepUp.complete(principal, await two.device.authenticate((await pd.services.stepUp.start(principal)).options))).stepUpToken };
      sent = vi.spyOn(sim, 'move');
    });
    afterAll(() => sent.mockRestore());

    const make = async (count: number): Promise<{ id: string; members: string[] }> => {
      if (!own) return schedule(each, count);
      const s = await pdSchedule(inst, 'USD', Array.from({ length: count }, () => true));
      return { id: s.id, members: s.parties };
    };
    const setStatus = (party: string, status: 'active' | 'removed') => db.query('update org.member set status = $2 where member_party_id = $1', [party, status]);
    const numbers = (memberCount: number, minor = each * BigInt(memberCount), cur: string = currency) => ({ memberCount, total: { minor: `${minor}`, currency: cur } });
    const post = (id: string, more: Record<string, unknown>, by: 'first' | 'second' = 'first') => {
      const body = { scheduleId: id, date: PD_DATE, dryRun: false, ...more };
      if (by === 'second') return runAs(own ? pd : app, second.token, inst.id, body, undefined, second.stepUp);
      return own ? runPd(inst.id, body) : runAs(app, tokens.finance1, INST, body);
    };
    const showed = async (id: string) => {
      const r = (await post(id, { dryRun: true })).body as { memberCount: number; total: { minor: string; currency: string } };
      return { memberCount: r.memberCount, total: r.total };
    };
    const changed = (current: ReturnType<typeof numbers>) => ({ status: 409, body: { code: 'IDEMPOTENCY_CONFLICT', reason: 'run_changed', current } });
    /** What the run left: its row, its approvals, its start, its payments and transfers, and the calls that move money. */
    const left = async (id: string) => {
      const wf = workflowId(id, PD_DATE);
      return {
        status: (await db.query<{ status: string }>('select status from org.allowance_run where workflow_id = $1', [wf])).rows[0]?.status,
        requests: (await db.query(`select 1 from ops.approval_request where subject = $1`, [wf])).rowCount,
        decisions: (await db.query(`select 1 from ops.approval_decision d join ops.approval_request a on a.id = d.request_id where a.subject = $1`, [wf])).rowCount,
        starts: (await db.query('select 1 from ops.workflow_marker where subject_id = $1', [id])).rowCount,
        payments: (await db.query('select 1 from org.allowance_payment where workflow_id = $1', [wf])).rowCount,
        transfers: (await db.query('select 1 from ops.transfer where idempotency_key like $1', [`${wf}:%`])).rowCount,
        sent: sent.mock.calls.length,
      };
    };
    const nothing = (sentBefore: number) => ({ status: 'preview', requests: 0, decisions: 0, starts: 0, payments: 0, transfers: 0, sent: sentBefore });
    /** Runs `then` right after the request's own preview is written: between its first reading of the list and the one it pays. */
    const afterFirstReading = (then: () => Promise<unknown>) => {
      const real = db.query.bind(db) as (sql: string, params?: unknown[]) => Promise<unknown>;
      let once = true;
      const spy = vi.spyOn(db, 'query').mockImplementation((async (sql: string, params?: unknown[]) => {
        const r = await real(sql, params);
        if (once && sql.includes('insert into org.allowance_run')) {
          once = false;
          await then();
        }
        return r;
      }) as unknown as typeof db.query);
      return { spent: () => !once, restore: () => spy.mockRestore() };
    };

    it('a run with no count and total, or with one that is not a count or an amount, answers 422 and writes nothing; a preview needs none', async () => {
      const s = await make(1);
      const before = sent.mock.calls.length;
      const good = numbers(1);
      const bad: unknown[] = [undefined, null, {}, { memberCount: 1 }, { total: good.total }, { ...good, memberCount: '1' }, { ...good, memberCount: 1.5 }, { ...good, memberCount: -1 }];
      for (const minor of [Number(each), '-1', '1.5', '', undefined]) bad.push({ ...good, total: { ...good.total, minor } });
      for (const cur of ['EUR', '', undefined]) bad.push({ ...good, total: { ...good.total, currency: cur } });
      for (const expected of bad) expect(await post(s.id, { expected }), JSON.stringify(expected)).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED' } });
      expect(await left(s.id)).toEqual({ ...nothing(before), status: undefined });
      expect(await showed(s.id)).toEqual(good);
    });

    it('a member added after the preview: 409 with the current numbers, nothing asked for and nobody paid; run with those numbers it pays them', async () => {
      const s = await make(3);
      await setStatus(s.members[2]!, 'removed');
      const expected = await showed(s.id);
      expect(expected).toEqual(numbers(2));
      await setStatus(s.members[2]!, 'active');
      const before = sent.mock.calls.length;
      const refused = await post(s.id, { expected });
      expect(refused).toMatchObject(changed(numbers(3)));
      expect(await left(s.id)).toEqual(nothing(before));
      const done = (await post(s.id, { expected: (refused.body as { current: unknown }).current })).body;
      expect(done).toMatchObject({ status: 'completed', failures: 0, ...numbers(3) });
      expect(await left(s.id)).toMatchObject({ payments: 3, sent: before + 3 });
    });

    it('a member removed after the preview: 409 with the current numbers and nobody paid', async () => {
      const s = await make(3);
      const expected = await showed(s.id);
      await setStatus(s.members[0]!, 'removed');
      const before = sent.mock.calls.length;
      expect(await post(s.id, { expected })).toMatchObject(changed(numbers(2)));
      expect(await left(s.id)).toEqual(nothing(before));
    });

    it('each number is compared by itself: another amount, count or currency is 409 and nobody is paid', async () => {
      const s = await make(2);
      const before = sent.mock.calls.length;
      const total = each * 2n;
      for (const expected of [numbers(2, total + 1n), numbers(2, total - 1n), numbers(2, 9_007_199_254_740_993n), numbers(1, total), numbers(3, total), numbers(2, total, own ? 'ILS' : 'USD')]) {
        expect(await post(s.id, { expected }), JSON.stringify(expected)).toMatchObject(changed(numbers(2)));
      }
      expect(await left(s.id)).toEqual(nothing(before));
    });

    it('a list that changes while the request is under way: 409 whether the numbers are those of its first reading or of its second, and nobody is paid', async () => {
      for (const [says, now] of [[1, 2], [2, 1]] as const) {
        const s = await make(2);
        await setStatus(s.members[1]!, 'removed');
        const before = sent.mock.calls.length;
        const hook = afterFirstReading(() => setStatus(s.members[1]!, 'active'));
        const r = await post(s.id, { expected: numbers(says) });
        hook.restore();
        expect(hook.spent()).toBe(true);
        expect(r).toMatchObject(changed(numbers(now)));
        expect(await left(s.id)).toEqual(nothing(before));
      }
    });

    it('a second approver whose waiting run has other numbers now gives no approval and nobody is paid; with the same numbers they do', async () => {
      const s = await make(2);
      await db.query('update org.allowance_schedule set amount_minor = 400000 where id = $1', [s.id]);
      const asked = numbers(2, 800_000n);
      if (!own) await app.services.ledger.post({ idempotencyKey: 'fund-t2332:settle', kind: 'deposit', effectiveAt: NOW, postings: [{ accountId: await app.services.accounts.systemAccount('partner_settlement', 'ILS'), currency, amountMinor: 5_000_000n }, { accountId: await app.services.accounts.institutionAccount(INST, 'ILS'), currency, amountMinor: -5_000_000n }], metadata: { institutionId: INST } });
      expect((await post(s.id, { expected: asked })).body).toMatchObject({ status: 'awaiting_second_approval', ...asked });
      const waiting = await left(s.id);
      expect(waiting).toMatchObject({ status: 'awaiting_second_approval', requests: 1, decisions: 1, payments: 0 });
      await setStatus(s.members[1]!, 'removed');
      expect(await post(s.id, { expected: asked }, 'second')).toMatchObject(changed(numbers(1, 400_000n)));
      expect(await left(s.id)).toEqual(waiting);
      await setStatus(s.members[1]!, 'active');
      expect((await post(s.id, { expected: asked }, 'second')).body).toMatchObject({ status: 'completed', ...asked });
      expect(await left(s.id)).toMatchObject({ decisions: 2, payments: 2, sent: waiting.sent + 2 });
    });

    it('a repeat of a paid run is compared as a whole: the same numbers pay nobody twice, and others are 409', async () => {
      const s = await make(2);
      expect((await post(s.id, { expected: numbers(2) })).body).toMatchObject({ status: 'completed', ...numbers(2) });
      const paid = await left(s.id);
      const paidOut = async () => (await db.query<{ n: number; total: string }>(`select count(*)::int as n, sum(amount_minor)::text as total from ops.transfer where state = 'settled' and idempotency_key like $1`, [`${workflowId(s.id, PD_DATE)}:%`])).rows[0];
      const once = { n: 2, total: `${each * 2n}` };
      expect(await paidOut()).toEqual(once);
      for (const expected of [numbers(0), numbers(1), numbers(3)]) expect(await post(s.id, { expected })).toMatchObject(changed(numbers(2)));
      expect(await left(s.id)).toEqual(paid);
      expect((await post(s.id, { expected: numbers(2) })).body).toMatchObject({ status: 'completed', ...numbers(2) });
      expect(await paidOut()).toEqual(once);
    });
  });

  // T-2305: `institutions.perDiemFunding` opens the five allowance operations for an institution on the per-diem rail, and nothing else.
  describe('a flag of its own for funding per-diems (T-2305, TST-INS-029)', () => {
    const on = { money: false, funding: false };
    const read1 = vi.fn<(key: string) => void>();
    beforeAll(() => {
      const real = pdFlags.isOn.bind(pdFlags);
      vi.spyOn(pdFlags, 'isOn').mockImplementation((key) => {
        read1(key);
        return key === 'institutions.money' ? on.money : key === 'institutions.perDiemFunding' ? on.funding : real(key);
      });
    });
    afterEach(() => void Object.assign(on, { money: false, funding: false }));
    afterAll(() => vi.mocked(pdFlags.isOn).mockRestore());

    const postPd = (institution: string, path: string, body: unknown) =>
      dispatch(pd, { method: 'POST', url: `/v1/institutions/${institution}/${path}`, headers: { authorization: `Bearer ${pdFinance}`, 'idempotency-key': `t2305-${uuidv7()}`, 'x-step-up': pdStepUp }, rawBody: body === undefined ? '' : JSON.stringify(body), now: NOW });
    const journalsOf = async (institution: string) => (await db.query(`select 1 from ledger.journal where kind = 'allowance' and metadata->>'institutionId' = $1`, [institution])).rowCount;
    const fund = async (institution: string, minor: bigint) =>
      app.services.ledger.post({ idempotencyKey: `fund-${institution}:settle`, kind: 'deposit', effectiveAt: NOW, postings: [{ accountId: await app.services.accounts.systemAccount('partner_settlement', 'USD'), currency: 'USD', amountMinor: minor }, { accountId: await app.services.accounts.institutionAccount(institution, 'USD'), currency: 'USD', amountMinor: -minor }], metadata: { institutionId: institution } });
    const runRow = async (wf: string) => (await db.query<{ status: string }>('select status from org.allowance_run where workflow_id = $1', [wf])).rows[0]?.status;
    const OFF = { status: 404, body: { code: 'FEATURE_OFF' } };

    for (const own of [true, false]) {
      for (const [money_, funding] of [[false, false], [true, false], [false, true], [true, true]] as const) {
        const answers = money_ || (funding && own);
        it(`${own ? 'per-diem' : 'ledger'} rail, institutions.money ${money_ ? 'on' : 'off'}, institutions.perDiemFunding ${funding ? 'on' : 'off'}: the five operations ${answers ? 'answer' : 'are off'}`, async () => {
          const inst = await institution(own);
          const s = await pdSchedule(inst, 'USD', [own]);
          if (!own) await fund(inst.id, 5_000n);
          Object.assign(on, { money: money_, funding });
          const schedules = await read(pd, pdFinance, `/institutions/${inst.id}/allowance-schedules`);
          const made = await postPd(inst.id, 'allowance-schedules', { name: 'Made', amount: { minor: '100', currency: 'ILS' }, cadence: 'once', cohort: { kind: 'all' } });
          const dry = await runPd(inst.id, { scheduleId: s.id, date: PD_DATE, dryRun: true });
          const ran = await runPd(inst.id, { scheduleId: s.id, date: PD_DATE, dryRun: false });
          const runs = await read(pd, pdFinance, `/institutions/${inst.id}/allowance-runs`);
          const stopped = await postPd(inst.id, `allowance-schedules/${s.id}/stop`, undefined);
          if (!answers) {
            for (const r of [schedules, made, dry, ran, runs, stopped]) expect(r).toMatchObject(OFF);
            expect((await db.query('select 1 from org.allowance_run where schedule_id = $1', [s.id])).rowCount).toBe(0);
            expect((await db.query('select active from org.allowance_schedule where institution_id = $1', [inst.id])).rows).toEqual([{ active: true }]);
          } else {
            const rail = own ? 'per_diem' : 'ledger';
            expect([schedules.status, made.status, dry.status, ran.status, runs.status, stopped.status]).toEqual([200, 201, 200, 200, 200, 200]);
            expect(dry.body).toMatchObject({ status: 'preview', rail });
            expect(ran.body).toMatchObject({ status: 'completed', rail, failures: 0, total: { minor: '2500', currency: 'USD' } });
            expect(await journalsOf(inst.id)).toBe(own ? 0 : 1);
          }
        });
      }
    }

    it('the role and institution answers come before the flag, with the new flag alone', async () => {
      const mine = await institution(true);
      const s = await pdSchedule(mine, 'USD', [true]);
      on.funding = true;
      expect(await runPd(INST, { scheduleId: s.id, date: PD_DATE, dryRun: true })).toMatchObject({ status: 403 });
      for (const r of [await read(pd, pdFinance, `/institutions/${INST}/allowance-schedules`), await postPd(INST, `allowance-schedules/${s.id}/stop`, undefined), await postPd(INST, 'allowance-schedules', {})]) expect(r).toMatchObject({ status: 404, body: { code: 'NOT_FOUND' } });
    });

    // The bank link ends after the handler has let the request in and before the run starts: here, as the start asks for its lock.
    const unlinkBeforeStart = (institution: string, meanwhile: () => void) => {
      const real = pd.services.institutionCredit.withLock.bind(pd.services.institutionCredit) as (...args: unknown[]) => Promise<unknown>;
      return vi.spyOn(pd.services.institutionCredit, 'withLock').mockImplementationOnce(async (...args: unknown[]) => {
        const ref = (await pd.services.usBanking.account(institution))!.ref!;
        await pd.services.usBanking.onProviderApplication(ref, 'rejected', NOW);
        meanwhile();
        return real(...args);
      });
    };
    it('an account unlinked between the request and the start: with the new flag alone the run is refused and no journal is made, though the ledger account could pay it', async () => {
      for (const [money_, funding, after] of [[false, true, true], [false, true, false], [true, true, true]] as const) {
        const inst = await institution(true);
        const s = await pdSchedule(inst, 'USD', [true]);
        await fund(inst.id, 5_000n);
        Object.assign(on, { money: money_, funding });
        const spy = unlinkBeforeStart(inst.id, () => (on.funding = after)); // the new flag may go off meanwhile, too
        const r = await runPd(inst.id, { scheduleId: s.id, date: PD_DATE, dryRun: false });
        expect(spy).toHaveBeenCalledOnce();
        spy.mockRestore();
        const wf = workflowId(s.id, PD_DATE);
        if (money_) {
          // The control: the same run is the ledger's to pay while institution money is on.
          expect(r).toMatchObject({ status: 200, body: { status: 'completed' } });
          expect(await journalsOf(inst.id)).toBe(1);
          continue;
        }
        expect(r).toMatchObject(OFF);
        expect([await journalsOf(inst.id), await runRow(wf)]).toEqual([0, 'preview']);
        expect((await db.query('select 1 from org.allowance_payment where workflow_id = $1', [wf])).rowCount).toBe(0);
        expect((await db.query(`select 1 from ops.transfer where idempotency_key like $1`, [`${wf}:%`])).rowCount).toBe(0);
        expect((await db.query('select 1 from ops.workflow_marker where subject_id = $1', [s.id])).rowCount).toBe(0);
      }
    });

    it('a date whose run is stored on the ledger rail is refused with the new flag alone, though the institution is on the per-diem rail now', async () => {
      const inst = await institution(true);
      const s = await pdSchedule(inst, 'USD', [true]);
      await fund(inst.id, 5_000n);
      await putMarker(db, { kind: 'allowance_rail', subjectId: s.id, seq: Date.parse(`${PD_DATE}T00:00:00Z`) / 86_400_000, value: 'ledger' });
      on.funding = true;
      const asked = vi.spyOn(pd.services.approvals, 'request');
      for (const dryRun of [true, false]) expect(await runPd(inst.id, { scheduleId: s.id, date: PD_DATE, dryRun })).toMatchObject(OFF);
      expect(asked).not.toHaveBeenCalled();
      asked.mockRestore();
      expect(await journalsOf(inst.id)).toBe(0);
      expect(await runPd(inst.id, { scheduleId: s.id, date: '2026-12-17', dryRun: false })).toMatchObject({ status: 200, body: { rail: 'per_diem', status: 'completed' } });
    });

    it('a run that has started ends on its rail when both flags go off while it pays', async () => {
      const inst = await institution(true);
      const s = await pdSchedule(inst, 'USD', [true, true]);
      on.funding = true;
      const real = sim.move.bind(sim);
      const spy = vi.spyOn(sim, 'move').mockImplementation(async (...args) => {
        on.funding = false;
        return real(...args);
      });
      const r = await runPd(inst.id, { scheduleId: s.id, date: PD_DATE, dryRun: false });
      expect(spy).toHaveBeenCalledTimes(2);
      spy.mockRestore();
      expect(on.funding).toBe(false);
      expect(r).toMatchObject({ status: 200, body: { status: 'completed', rail: 'per_diem', failures: 0, total: { minor: '5000' } } });
      expect(await journalsOf(inst.id)).toBe(0);
    });

    it('collections, fees, deposits, payouts and credit answer off with the new flag alone, and none of them reads it', async () => {
      const inst = await institution(true);
      const party = uuidv7(NOW);
      const fee = uuidv7();
      on.funding = true;
      read1.mockClear();
      expect(await postPd(inst.id, 'fee-items', {})).toMatchObject(OFF);
      await expect(pd.services.collections.pay(party, fee, NOW)).rejects.toMatchObject({ code: 'FEATURE_OFF' });
      await expect(pd.services.payouts.requireOn()).rejects.toMatchObject({ code: 'FEATURE_OFF' });
      await expect(pd.services.deposits.list(inst.id, party)).rejects.toMatchObject({ code: 'FEATURE_OFF' });
      await expect(pd.services.institutionCredit.requireHeadroom(inst.id, money(100n, 'USD'), 'allowance:none:2026-12-10')).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
      expect(read1).toHaveBeenCalledWith('institutions.money');
      expect(read1).toHaveBeenCalledWith('payouts.nium');
      expect(read1).not.toHaveBeenCalledWith('institutions.perDiemFunding');
    });
  });
});

describe('TST-AUTH-003: the 24-hour recovery hold covers running an allowance (T-1883)', () => {
  // The last minute of a hold: it started RECOVERY_HOLD_MS before `until`.
  const started = NOW.getTime() + 60_000 - RECOVERY_HOLD_MS;
  const until = new Date(started + RECOVERY_HOLD_MS);
  const before = new Date(until.getTime() - 1);
  const refusal = { status: 403, body: { code: 'RECOVERY_HOLD', restrictedUntil: until.toISOString() } };
  let held = '';
  beforeAll(async () => {
    const s = app.services;
    const who = await signUp(app, '+972501230021');
    await db.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'finance')`, [who.partyId, INST]);
    await s.identity.setRestriction(who.partyId, until.toISOString(), 'otp_recovery');
    await s.identity.setUserRoles(who.partyId, ['member', 'org_finance']);
    held = (await s.tokens.issue({ partyId: who.partyId, deviceId: 'web-+972501230021', roles: ['org_finance'] })).accessToken;
    const principal = await s.tokens.verifyAccess(held);
    const su = await s.stepUp.start(principal);
    stepUps.set(held, (await s.stepUp.complete(principal, await who.device.authenticate(su.options))).stepUpToken);
  });
  const heldRun = async (body: unknown, now: Date) =>
    dispatch(app, { method: 'POST', url: `/v1/institutions/${INST}/allowance-runs`, headers: { authorization: `Bearer ${held}`, 'idempotency-key': 'run-held-1', 'x-step-up': stepUps.get(held)! }, rawBody: await asPlanned(body), now });
  const written = async () => ({
    runs: (await db.query('select * from org.allowance_run order by workflow_id')).rows,
    payments: (await db.query('select count(*)::int as n from org.allowance_payment')).rows[0],
    transfers: (await db.query('select count(*)::int as n from ops.transfer')).rows[0],
    journals: (await db.query('select count(*)::int as n from ledger.journal')).rows[0],
    requests: (await db.query('select * from ops.approval_request order by id')).rows,
    decisions: (await db.query('select count(*)::int as n from ops.approval_decision')).rows[0],
    audit: (await db.query('select count(*)::int as n from audit.entry')).rows[0],
  });

  it('a real run is refused to the last millisecond and writes nothing, a dry run stays open, it runs when the hold ends, and its replay is refused', async () => {
    const s = await schedule(20_000n, 2);
    const body = { scheduleId: s.id, date: '2026-11-20', dryRun: false };
    expect((await heldRun({ ...body, dryRun: true }, NOW)).body).toMatchObject({ status: 'preview' });
    const untouched = await written();
    for (const now of [NOW, before]) expect(await heldRun(body, now)).toMatchObject(refusal);
    expect(await written()).toEqual(untouched);
    expect(await heldRun(body, until)).toMatchObject({ status: 200, body: { status: 'completed' } });
    expect(await heldRun(body, before)).toMatchObject(refusal);
  });

  it('a new schedule is refused to the last millisecond and writes nothing, is made when the hold ends, and its replay is refused', async () => {
    const create = (now: Date, stepUp = stepUps.get(held)!) =>
      dispatch(app, { method: 'POST', url: `/v1/institutions/${INST}/allowance-schedules`, headers: { authorization: `Bearer ${held}`, 'idempotency-key': 'sched-held-1', 'x-step-up': stepUp }, rawBody: JSON.stringify({ name: 'Held weekly', amount: { minor: '10000', currency: 'ILS' }, cadence: 'weekly', cohort: { kind: 'all' } }), now });
    const rows = async () => ({
      schedules: (await db.query('select * from org.allowance_schedule order by id')).rows,
      requests: (await db.query('select * from org.allowance_schedule_request order by idempotency_key')).rows,
    });
    const untouched = await rows();
    for (const now of [NOW, before]) expect(await create(now)).toMatchObject(refusal);
    expect(await create(NOW, '')).toMatchObject({ status: 401, body: { code: 'STEP_UP_REQUIRED' } });
    expect(await rows()).toEqual(untouched);
    expect(await create(until)).toMatchObject({ status: 201, body: { name: 'Held weekly' } });
    expect(await create(before)).toMatchObject(refusal);
  });

  it('no second approval is recorded in the hold', async () => {
    const s = await schedule(300_000n, 2);
    const body = { scheduleId: s.id, date: '2026-11-21', dryRun: false };
    expect((await runAs(app, tokens.finance1, INST, body)).body).toMatchObject({ status: 'awaiting_second_approval' });
    const untouched = await written();
    expect(await heldRun(body, NOW)).toMatchObject(refusal);
    expect(await written()).toEqual(untouched);
    expect(await heldRun(body, until)).toMatchObject({ status: 200, body: { status: 'completed' } });
  });
});

// T-2321: a schedule with the cadence `once` pays on one date. The request is refused before a preview row, an approval or a payment is written.
describe('a one-time schedule pays on one date (T-2321, TST-INS-003)', () => {
  const once = async (amountMinor: bigint, count: number) => {
    const s = await schedule(amountMinor, count);
    await db.query(`update org.allowance_schedule set cadence = 'once' where id = $1`, [s.id]);
    return s;
  };
  const ask = (id: string, date: string, dryRun = false, token = tokens.finance1) => runAs(app, token, INST, { scheduleId: id, date, dryRun });
  const refused = { status: 409, body: { code: 'IDEMPOTENCY_CONFLICT', reason: 'schedule_already_ran' } };
  const runDatesOf = async (id: string) => (await db.query<{ d: string }>('select run_date::text as d from org.allowance_run where schedule_id = $1 order by run_date', [id])).rows.map((x) => x.d);
  const approvals = async (id: string) => (await db.query(`select 1 from ops.approval_request where kind = 'allowance_run' and subject like $1`, [`allowance:${id}:%`])).rowCount;
  const held = async (m: string) => (await app.services.accounts.purses(m)).find((p) => p.currency === 'ILS')!.available.minor;

  it('once it paid, a run and a preview for another date answer 409 and write nothing; its own date replays', async () => {
    const s = await once(20_000n, 1);
    expect((await ask(s.id, '2026-11-10')).body).toMatchObject({ status: 'completed' });
    expect(await ask(s.id, '2026-11-12')).toMatchObject(refused);
    expect(await ask(s.id, '2026-11-12', true)).toMatchObject(refused);
    expect([await runDatesOf(s.id), await approvals(s.id)]).toEqual([['2026-11-10'], 1]);
    expect((await ask(s.id, '2026-11-10')).body).toMatchObject({ status: 'completed', failures: 0 });
    expect(await held(s.members[0]!)).toBe(20_000n);
  });

  it('two dates that wait for a second approver: the first approved pays, and the other is refused with no approval recorded', async () => {
    const s = await once(300_000n, 2);
    for (const date of ['2026-11-13', '2026-11-14']) expect((await ask(s.id, date)).body).toMatchObject({ status: 'awaiting_second_approval' });
    expect((await ask(s.id, '2026-11-13', false, tokens.finance2)).body).toMatchObject({ status: 'completed' });
    expect(await ask(s.id, '2026-11-14', false, tokens.finance2)).toMatchObject(refused);
    expect((await db.query<{ status: string }>(`select status from ops.approval_request where subject = $1`, [workflowId(s.id, '2026-11-14')])).rows).toEqual([{ status: 'awaiting_second_approval' }]);
    for (const m of s.members) expect(await held(m)).toBe(300_000n);
  });

  it('two dates asked for at once: one pays and the other is refused', async () => {
    const s = await once(20_000n, 1);
    const answers = await Promise.all(['2026-11-15', '2026-11-16'].map((d) => ask(s.id, d)));
    expect(answers.map((a) => a.status).sort()).toEqual([200, 409]);
    expect(await held(s.members[0]!)).toBe(20_000n);
  });
});

// T-1811: finance stops a schedule. It leaves what is ahead, never what was paid; a run in progress finishes first.
describe('stop a schedule (T-1811, TST-INS-003)', () => {
  const stop = (id: string, o: { token?: string; on?: App; institution?: string } = {}) =>
    dispatch(o.on ?? app, { method: 'POST', url: `/v1/institutions/${o.institution ?? INST}/allowance-schedules/${id}/stop`, headers: { authorization: `Bearer ${o.token ?? tokens.finance1}` }, rawBody: '', now: NOW });
  const active = async (id: string) => (await db.query<{ active: boolean }>('select active from org.allowance_schedule where id = $1', [id])).rows[0]!.active;
  const audited = async (id: string) =>
    (await db.query<{ actor_id: string; actor_role: string; subject: string; payload: unknown }>(`select actor_id, actor_role, subject, payload from audit.entry where action = 'institution.allowance_schedule.stop' and payload->>'scheduleId' = $1`, [id])).rows;
  const listed = async (id: string) => ((await read(app, tokens.finance1, `/institutions/${INST}/allowance-schedules`)).body as { items: { id: string }[] }).items.some((x) => x.id === id);
  /** Whether the dashboard has it among the runs ahead (it shows the first few only). */
  const upcoming = async (id: string) => ((await read(app, tokens.finance1, `/institutions/${INST}/dashboard`)).body as { upcomingRuns: { scheduleId: string }[] }).upcomingRuns.some((x) => x.scheduleId === id);
  const history = async (id: string) => ((await read(app, tokens.finance1, `/institutions/${INST}/allowance-runs`)).body as { items: (RunItem & { scheduleId: string })[] }).items.filter((x) => x.scheduleId === id);
  const moneyRows = async () => ({
    transfers: (await db.query('select * from ops.transfer order by id')).rows,
    journals: (await db.query('select * from ledger.journal order by id')).rows,
    postings: (await db.query('select * from ledger.posting order by id')).rows,
  });
  const stopped = (id: string) => ({ status: 200, body: { id, status: 'stopped' } });

  it('finance stops it: it leaves the list and the dashboard, one audit row names both ids, and a repeat answers the same and writes nothing', async () => {
    await db.query('update org.allowance_schedule set active = false where institution_id = $1', [INST]);
    const s = await schedule(20_000n, 1);
    expect([await listed(s.id), await upcoming(s.id)]).toEqual([true, true]);
    const first = await stop(s.id);
    expect(first).toMatchObject({ status: 200 });
    expect(first.body).toEqual({ id: s.id, status: 'stopped' });
    expect([await listed(s.id), await upcoming(s.id), await active(s.id)]).toEqual([false, false, false]);
    const row = [{ actor_id: F1, actor_role: 'org_finance', subject: INST, payload: { institutionId: INST, scheduleId: s.id } }];
    expect(await audited(s.id)).toEqual(row);
    expect(await stop(s.id, { token: tokens.finance2 })).toMatchObject(stopped(s.id));
    expect(await audited(s.id)).toEqual(row);
  });

  it('staff and admin roles get 403, another institution and an unknown schedule 404, with institutions.money off FEATURE_OFF, in that order; nothing changes', async () => {
    const s = await schedule(20_000n, 1);
    const admin = uuidv7(NOW);
    await db.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'admin')`, [admin, INST]);
    const adminToken = (await app.services.tokens.issue({ partyId: await signedUp(app.services.identity, admin, ['org_admin']), deviceId: 'web', roles: ['org_admin'] })).accessToken;
    for (const token of [tokens.orgStaff, adminToken]) for (const on of [app, off]) expect(await stop(s.id, { token, on, institution: OTHER })).toMatchObject({ status: 403, body: { code: 'FORBIDDEN' } });
    for (const on of [app, off]) expect(await stop(s.id, { token: tokens.otherFinance, on })).toMatchObject({ status: 404, body: { code: 'NOT_FOUND', detail: 'Institution not found' } });
    expect((await stop(uuidv7(), { on: off })).body).toMatchObject({ code: 'FEATURE_OFF' });
    expect((await stop(s.id, { on: off })).body).toMatchObject({ code: 'FEATURE_OFF' });
    // Its own institution, but not its schedule; and ids that name none.
    expect(await stop(s.id, { token: tokens.otherFinance, institution: OTHER })).toMatchObject({ status: 404, body: { code: 'NOT_FOUND', detail: 'Schedule not found' } });
    for (const id of [uuidv7(), 'nope']) expect(await stop(id)).toMatchObject({ status: 404, body: { code: 'NOT_FOUND', detail: 'Schedule not found' } });
    expect(await active(s.id)).toBe(true);
    expect(await audited(s.id)).toEqual([]);
  });

  it('a run that waits for its second approver is refused after the stop, and no money row changes', async () => {
    const s = await schedule(300_000n, 2);
    const body = { scheduleId: s.id, date: '2026-11-16', dryRun: false };
    expect((await runAs(app, tokens.finance1, INST, body)).body).toMatchObject({ status: 'awaiting_second_approval' });
    const before = await moneyRows();
    expect(await stop(s.id)).toMatchObject(stopped(s.id));
    expect(await runAs(app, tokens.finance2, INST, body)).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED', detail: 'Schedule is not active' } });
    expect(await moneyRows()).toEqual(before);
    expect(await history(s.id)).toMatchObject([{ status: 'awaiting_second_approval', paid: 0 }]);
  });

  it('while a run pays, the stop answers 409 run_in_progress and changes nothing; the run completes, and then the schedule stops', async () => {
    const s = await schedule(20_000n, 2);
    const real = app.services.transfers.create.bind(app.services.transfers);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let enter!: () => void;
    const paying = new Promise<void>((r) => (enter = r));
    const spy = vi.spyOn(app.services.transfers, 'create').mockImplementation(async (...args) => {
      enter();
      await gate;
      return real(...args);
    });
    try {
      const run = runAs(app, tokens.finance1, INST, { scheduleId: s.id, date: '2026-11-17', dryRun: false });
      await Promise.race([paying, run]);
      expect(await stop(s.id)).toMatchObject({ status: 409, body: { code: 'IDEMPOTENCY_CONFLICT', reason: 'run_in_progress' } });
      expect([await active(s.id), await audited(s.id)]).toEqual([true, []]);
      release();
      expect((await run).body).toMatchObject({ status: 'completed', failures: 0, total: { minor: '40000' } });
    } finally {
      release();
      spy.mockRestore();
    }
    expect(await stop(s.id)).toMatchObject(stopped(s.id));
  });

  it('the history lists every past run as it was, and the members keep what they were paid', async () => {
    const s = await schedule(20_000n, 1);
    for (const date of ['2026-11-18', '2026-11-19']) expect((await runAs(app, tokens.finance1, INST, { scheduleId: s.id, date, dryRun: false })).body).toMatchObject({ status: 'completed' });
    const [runs, rows] = [await history(s.id), await moneyRows()];
    expect(runs).toHaveLength(2);
    expect(await stop(s.id)).toMatchObject(stopped(s.id));
    expect(await history(s.id)).toEqual(runs);
    expect(await moneyRows()).toEqual(rows);
  });

  it('a schedule with the same name can be made after a stop, and a replay of the first request still answers the first schedule', async () => {
    const create = (key: string, stepUp: string) =>
      dispatch(app, { method: 'POST', url: `/v1/institutions/${INST}/allowance-schedules`, headers: { authorization: `Bearer ${tokens.finance1}`, 'idempotency-key': key, 'x-step-up': stepUp }, rawBody: JSON.stringify(weekly('10000')), now: NOW });
    const fresh = await freshStepUp();
    const first = await create('sched-stop-1', fresh);
    const id = (first.body as { id: string }).id;
    expect(await stop(id)).toMatchObject(stopped(id));
    const second = await create('sched-stop-2', fresh);
    expect(second).toMatchObject({ status: 201, body: { name: 'Shiur Alef weekly' } });
    expect((second.body as { id: string }).id).not.toBe(id);
    expect(await create('sched-stop-1', fresh)).toMatchObject({ status: 201, body: first.body });
    expect([await listed(id), await listed((second.body as { id: string }).id)]).toEqual([false, true]);
  });

  // T-2112: the stop ends, with it, every ledger payment of the schedule that was still open.
  it('ends every open transfer of the schedule: failed without a journal, settled with one; the rows, the view and one audit row agree (T-2112)', async () => {
    /** A closed run of three members of `institution`: one transfer `created`, one `submitted`, one `submitted` with its journal posted. */
    const openRun = async (date: string, institution = INST, spelled = (id: string) => id) => {
      const s = await schedule(20_000n, 3, institution);
      // A stored key may carry the schedule id in upper case.
      const wf = workflowId(spelled(s.id), date);
      await db.query(`insert into org.allowance_run (workflow_id, schedule_id, run_date, status, member_count, total_minor, currency, failures) values ($1, $2, $3, 'failed', 3, 60000, 'ILS', 2)`, [wf, s.id, date]);
      const keys = s.members.map((m) => `${wf}:${m}`);
      const made = [];
      for (const [i, m] of s.members.entries()) made.push(await app.services.transfers.create({ idempotencyKey: keys[i]!, kind: 'allowance', toPartyId: m, amount: money(20_000n, 'ILS') }, NOW));
      for (const t of made.slice(1)) await app.services.transfers.apply(t.id, 'submit', NOW);
      const master = await app.services.accounts.institutionAccount(institution, 'ILS');
      const wallet = await app.services.accounts.memberAccount(s.members[2]!, 'wallet', 'ILS');
      const journal = await app.services.ledger.post({ idempotencyKey: `${keys[2]!}:settle`, kind: 'allowance', transferId: made[2]!.id, effectiveAt: NOW, postings: [{ accountId: master, currency: 'ILS', amountMinor: 20_000n }, { accountId: wallet, currency: 'ILS', amountMinor: -20_000n }] });
      // The second was refused for funds (a failed row, its transfer still open), the first has a pending row and the third none yet.
      await db.query(`insert into org.allowance_payment (workflow_id, member_party_id, transfer_key, status, attempts, error, updated_at) values ($1, $2, $3, 'failed', 3, 'Not enough', $4), ($1, $5, $6, 'pending', 1, null, $4)`, [wf, s.members[1]!, keys[1]!, NOW, s.members[0]!, keys[0]!]);
      return { ...s, wf, keys, journal: journal.id };
    };
    const transfersOf = async (wf: string) => (await db.query<{ idempotency_key: string; state: string; failure_code: string | null; journal_id: string | null }>('select idempotency_key, state, failure_code, journal_id from ops.transfer where idempotency_key like $1 order by idempotency_key', [`${wf}:%`])).rows;
    const rowsOf = async (wf: string) => (await db.query<{ transfer_key: string; status: string; journal_id: string | null }>('select transfer_key, status, journal_id from org.allowance_payment where workflow_id = $1 order by transfer_key', [wf])).rows;
    const everything = async () => ({ ...(await moneyRows()), payments: (await db.query('select * from org.allowance_payment order by workflow_id, member_party_id')).rows, audits: (await db.query('select count(*)::int as n from audit.entry')).rows[0] });
    const journals = async () => (await db.query('select 1 from ledger.journal')).rowCount;

    const x = await openRun('2026-11-22', INST, (id) => id.toUpperCase());
    const sibling = await openRun('2026-11-22');
    const elsewhere = await openRun('2026-11-22', OTHER);
    const others = async () => [await transfersOf(sibling.wf), await rowsOf(sibling.wf), await transfersOf(elsewhere.wf), await rowsOf(elsewhere.wf)];
    const [untouched, posted] = [await others(), await journals()];

    expect(await stop(x.id)).toMatchObject(stopped(x.id));
    const by = new Map((await transfersOf(x.wf)).map((t) => [t.idempotency_key, t]));
    for (const k of x.keys.slice(0, 2)) expect(by.get(k)).toMatchObject({ state: 'failed', failure_code: 'SCHEDULE_STOPPED', journal_id: null });
    expect(by.get(x.keys[2]!)).toMatchObject({ state: 'settled', failure_code: null, journal_id: x.journal });
    expect(await rowsOf(x.wf)).toEqual(
      [
        { transfer_key: x.keys[0]!, status: 'failed', journal_id: null },
        { transfer_key: x.keys[1]!, status: 'failed', journal_id: null },
        { transfer_key: x.keys[2]!, status: 'paid', journal_id: x.journal },
      ].sort((a, b) => (a.transfer_key < b.transfer_key ? -1 : 1)),
    );
    expect(await history(x.id)).toMatchObject([{ paid: 1, failed: 2, pending: 0, paidTotal: { minor: '20000' } }]);
    // An earlier refusal keeps what it said.
    expect((await db.query('select error from org.allowance_payment where transfer_key = any($1::text[]) order by array_position($1::text[], transfer_key)', [x.keys])).rows).toEqual([{ error: 'schedule_stopped' }, { error: 'Not enough' }, { error: null }]);
    expect(await audited(x.id)).toHaveLength(1);
    expect(await journals()).toBe(posted);
    expect(await others()).toEqual(untouched);

    const after = await everything();
    expect(await stop(x.id)).toMatchObject(stopped(x.id));
    expect(await everything()).toEqual(after);
  });
});

// T-2333: an approval covers the count and total it was given for; more than that is asked for again, by the rule for the new total.
describe('a run is covered by the approval given for it (T-2333, TST-INS-004, REQ-INS-004)', () => {
  beforeAll(async () => {
    await app.services.ledger.post({ idempotencyKey: 'fund-t2333:settle', kind: 'deposit', effectiveAt: NOW, postings: [{ accountId: await app.services.accounts.systemAccount('partner_settlement', 'ILS'), currency: 'ILS', amountMinor: 10_000_000n }, { accountId: await app.services.accounts.institutionAccount(INST, 'ILS'), currency: 'ILS', amountMinor: -10_000_000n }], metadata: { institutionId: INST } });
  });
  type Item = RunItem & { memberCount: number; requestedByMe: boolean };
  const ask = async (id: string, date: string, token = tokens.finance1) => (await runAs(app, token, INST, { scheduleId: id, date, dryRun: false })).body;
  /** `count` more members in the schedule's cohort. */
  const join = async (s: { id: string; members: string[] }, count: number) => {
    const more = await schedule(1n, count);
    s.members.push(...more.members);
    await db.query('update org.allowance_schedule set member_filter = $2::jsonb where id = $1', [s.id, JSON.stringify(s.members)]);
  };
  /** The start of the next run is refused after its approval, as the bank or KYB would. */
  const refuseStart = () => vi.spyOn(app.services.institutionCredit, 'withLock').mockRejectedValueOnce(new Error('start refused'));
  const requests = async (wf: string) =>
    (await db.query<{ subject: string; status: string; amount_minor: string; required: number; requested_by: string; payload: unknown }>(`select subject, status, amount_minor::text, required, requested_by, payload from ops.approval_request where kind = 'allowance_run' and subject like $1 order by length(subject), subject`, [`${wf}%`])).rows;
  const paidOf = async (wf: string) => (await db.query<{ m: string }>(`select t.to_party_id as m from ledger.journal j join ops.transfer t on t.id = j.transfer_id where t.idempotency_key like $1 order by 1`, [`${wf}:%`])).rows.map((x) => x.m);
  const item = async (wf: string, token = tokens.finance1) => ((await read(app, token, `/institutions/${INST}/allowance-runs`)).body as { items: Item[] }).items.filter((x) => x.workflowId === wf);
  const [ONE, TWO] = [{ displayName: 'Finance •••• 0001' }, { displayName: 'Finance •••• 0002' }];

  it('records the count and total an approval is for', async () => {
    const s = await schedule(20_000n, 2);
    await ask(s.id, '2026-12-01');
    const wf = workflowId(s.id, '2026-12-01');
    expect(await requests(wf)).toEqual([{ subject: wf, status: 'approved', amount_minor: '40000', required: 1, requested_by: F1, payload: { memberCount: 2 } }]);
  });

  it('approved by one person and not started: more people at the limit run with a new approval', async () => {
    const s = await schedule(100_000n, 2);
    const wf = workflowId(s.id, '2026-12-02');
    refuseStart();
    await ask(s.id, '2026-12-02');
    expect([await paidOf(wf), (await requests(wf)).map((x) => x.status)]).toEqual([[], ['approved']]);
    await join(s, 3); // exactly ₪5,000
    expect(await ask(s.id, '2026-12-02', tokens.finance2)).toMatchObject({ status: 'completed', memberCount: 5 });
    expect((await requests(wf)).map((x) => [x.status, x.amount_minor, x.required, x.requested_by, x.payload])).toEqual([['approved', '200000', 1, F1, { memberCount: 2 }], ['approved', '500000', 1, F2, { memberCount: 5 }]]);
    expect(await item(wf)).toMatchObject([{ requestedBy: TWO, requestedByMe: false, approvedBy: [TWO] }]);
  });

  it('approved by one person and not started: more people above the limit wait for a second person, and the first cannot complete it alone', async () => {
    const s = await schedule(200_000n, 2);
    const wf = workflowId(s.id, '2026-12-03');
    refuseStart();
    await ask(s.id, '2026-12-03');
    await join(s, 1); // ₪6,000
    for (let i = 0; i < 2; i++) expect(await ask(s.id, '2026-12-03')).toMatchObject({ workflowId: wf, status: 'awaiting_second_approval', memberCount: 3 });
    expect(await paidOf(wf)).toEqual([]);
    expect(await item(wf)).toMatchObject([{ status: 'awaiting_second_approval', memberCount: 3, total: { minor: '600000' }, requestedBy: ONE, approvedBy: [ONE] }]);
    expect(await ask(s.id, '2026-12-03', tokens.finance2)).toMatchObject({ status: 'completed', memberCount: 3 });
    expect(await paidOf(wf)).toEqual([...s.members].sort());
    expect(await item(wf)).toMatchObject([{ status: 'completed', requestedBy: ONE, approvedBy: [ONE, TWO] }]);
  });

  it('approved by two people and not started: with more people neither earlier approval counts, and the history names the latest request', async () => {
    const s = await schedule(300_000n, 2);
    const wf = workflowId(s.id, '2026-12-04');
    await ask(s.id, '2026-12-04');
    refuseStart();
    await ask(s.id, '2026-12-04', tokens.finance2);
    await join(s, 1);
    for (let i = 0; i < 2; i++) expect(await ask(s.id, '2026-12-04', tokens.finance2)).toMatchObject({ status: 'awaiting_second_approval', memberCount: 3 });
    expect(await paidOf(wf)).toEqual([]);
    expect(await item(wf, tokens.finance2)).toMatchObject([{ requestedBy: TWO, requestedByMe: true, approvedBy: [TWO] }]);
    expect(await ask(s.id, '2026-12-04')).toMatchObject({ status: 'completed', memberCount: 3 });
    expect(await item(wf)).toMatchObject([{ requestedBy: TWO, requestedByMe: false, approvedBy: [TWO, ONE] }]);
    expect(await paidOf(wf)).toEqual([...s.members].sort());
  });

  it('waiting: a second person who asks with more people starts a new request, and the one it replaces is expired and cannot be completed', async () => {
    const s = await schedule(300_000n, 2);
    const wf = workflowId(s.id, '2026-12-05');
    await ask(s.id, '2026-12-05');
    const first = (await app.services.approvals.find('allowance_run', wf))!;
    await join(s, 1);
    expect(await ask(s.id, '2026-12-05', tokens.finance2)).toMatchObject({ status: 'awaiting_second_approval', memberCount: 3 });
    expect((await requests(wf)).map((x) => [x.status, x.requested_by, x.payload])).toEqual([['expired', F1, { memberCount: 2 }], ['awaiting_second_approval', F2, { memberCount: 3 }]]);
    await expect(app.services.approvals.decide(first.id, { partyId: F2, role: 'finance' }, 'approve', NOW, { expectedKind: 'allowance_run' })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await paidOf(wf)).toEqual([]);
    expect(await ask(s.id, '2026-12-05')).toMatchObject({ status: 'completed', memberCount: 3 });
    expect(await paidOf(wf)).toEqual([...s.members].sort());
  });

  it('waiting, with the numbers the history shows: a list that changed since is 409 and the request stays; the current numbers start or complete one by the same rule (T-2332)', async () => {
    const s = await schedule(300_000n, 3);
    const [wf, date] = [workflowId(s.id, '2026-12-08'), '2026-12-08'];
    const cohort = (n: number) => db.query('update org.allowance_schedule set member_filter = $2::jsonb where id = $1', [s.id, JSON.stringify(s.members.slice(0, n))]);
    const send = (token: string, expected: unknown) => runAs(app, token, INST, { scheduleId: s.id, date, dryRun: false, expected });
    const shown = async () => {
      const x = (await item(wf))[0]!;
      return { memberCount: x.memberCount, total: x.total };
    };
    const statuses = async () => (await requests(wf)).map((x) => [x.status, x.payload]);
    await cohort(2);
    await ask(s.id, date);
    await cohort(3);
    // More people than the waiting row shows.
    const refused = await send(tokens.finance2, await shown());
    expect(refused).toMatchObject({ status: 409, body: { reason: 'run_changed', current: { memberCount: 3 } } });
    expect(await statuses()).toEqual([['awaiting_second_approval', { memberCount: 2 }]]);
    expect((await send(tokens.finance2, (refused.body as { current: unknown }).current)).body).toMatchObject({ status: 'awaiting_second_approval', memberCount: 3, needsSecondApproval: true });
    expect(await statuses()).toEqual([['expired', { memberCount: 2 }], ['awaiting_second_approval', { memberCount: 3 }]]);
    expect([(await shown()).memberCount, await paidOf(wf)]).toEqual([3, []]);
    // Fewer than it shows: the request covers them.
    await cohort(2);
    const fewer = await send(tokens.finance1, await shown());
    expect(fewer).toMatchObject({ status: 409, body: { reason: 'run_changed', current: { memberCount: 2 } } });
    expect((await statuses()).at(-1)).toEqual(['awaiting_second_approval', { memberCount: 3 }]);
    expect((await send(tokens.finance1, (fewer.body as { current: unknown }).current)).body).toMatchObject({ status: 'completed', memberCount: 2 });
    expect(await paidOf(wf)).toEqual(s.members.slice(0, 2).sort());
  });

  it('fewer people, or the same, go on under the approval the run has', async () => {
    const s = await schedule(300_000n, 3);
    const wf = workflowId(s.id, '2026-12-06');
    await ask(s.id, '2026-12-06');
    await db.query('update org.allowance_schedule set member_filter = $2::jsonb where id = $1', [s.id, JSON.stringify(s.members.slice(0, 2))]);
    expect(await ask(s.id, '2026-12-06')).toMatchObject({ status: 'awaiting_second_approval' });
    expect(await ask(s.id, '2026-12-06', tokens.finance2)).toMatchObject({ status: 'completed', memberCount: 2 });
    expect(await ask(s.id, '2026-12-06')).toMatchObject({ status: 'completed', memberCount: 2 });
    expect(await requests(wf)).toHaveLength(1);
    expect(await paidOf(wf)).toEqual(s.members.slice(0, 2).sort());
  });

  it('a run that paid its people and is asked for again with one more pays only that one, once, under the same keys', async () => {
    const s = await schedule(200_000n, 2);
    const wf = workflowId(s.id, '2026-12-07');
    expect(await ask(s.id, '2026-12-07')).toMatchObject({ status: 'completed' });
    const before = await paidOf(wf);
    await join(s, 1);
    expect(await ask(s.id, '2026-12-07')).toMatchObject({ status: 'awaiting_second_approval' });
    expect(await paidOf(wf)).toEqual(before);
    for (const token of [tokens.finance2, tokens.finance1]) expect(await ask(s.id, '2026-12-07', token)).toMatchObject({ workflowId: wf, status: 'completed', memberCount: 3 });
    expect(await paidOf(wf)).toEqual([...s.members].sort());
  });
});
