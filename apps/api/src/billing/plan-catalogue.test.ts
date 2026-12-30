// TST-ADM-006 plan versions from the admin API (T-0932): Zuz finance proposes a version and a second finance member
// approves it; until then no one joins on it. The proposer cannot approve (409) and support cannot propose (403); then
// B approves and a new membership quotes the new price, while a member on the earlier version keeps theirs. A bad
// price, term or currency answers 422; a rejected version is never offered; a version is never edited.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { money, uuidv7 } from '@zuz/domain';
import { SimulatorHost } from '@zuz/simulators';
import { staffFor, staffOf, stepUpHeaders } from '../test-staff.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { createApp, type App } from '../app.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { approvalSubject, parseVersion, PlanCatalogue, type PlanVersionView } from './plan-catalogue.ts';
import { PlanService } from './plans.ts';
import { approvalsAsGiven, approveOwn } from '../test-approvals.ts';

let db: TestDatabase;
let app: App;
let privateKey: CryptoKey;
const NOW = new Date('2026-11-10T09:00:00Z');
const A = { sub: 'finance-a', roles: ['finance'] };
const B = { sub: 'finance-b', roles: ['finance'] };
const SUPPORT = { sub: 'support-1', roles: ['support'] };
const CLUB = { 'esim.dataGb': { limit: '5', unit: 'gb', period: 'month' }, 'concierge.calls': { limit: '3', unit: 'calls', period: 'term' } };

const token = (sub: string, roles: string[]) =>
  staffFor(db, sub, roles, { key: privateKey, now: NOW }).then((x) => x.token(NOW));
const call = async (who: { sub: string; roles: string[] }, method: string, url: string, body?: unknown) =>
  dispatch(app, { method, url: `/v1${url}`, headers: await stepUpHeaders(app.services.identity, { authorization: `Bearer ${await token(who.sub, who.roles)}` }, NOW), rawBody: body === undefined ? '' : JSON.stringify(body), now: NOW });
const proposal = (over: Record<string, unknown> = {}) => ({ planCode: 'club-il', name: 'Zuz Israel', market: 'IL', price: { minor: '18000', currency: 'ILS' }, termMonths: 10, entitlements: CLUB, reason: 'Launch price, approved by the board', ...over });
const join = (planCode = 'club-il') => {
  const memberPartyId = uuidv7(NOW);
  return app.services.memberships.create({ idempotencyKey: `join-${memberPartyId}`, memberPartyId, funderPartyId: uuidv7(NOW), funderEmail: 'dana@example.com', planCode }, NOW);
};

beforeAll(async () => {
  db = await createTestDatabase();
  const pair = await generateKeyPair('ES256');
  privateKey = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' };
  app = approvalsAsGiven(createApp({ db, registry: new SimulatorHost().registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', staffJwks: [jwk], clock: () => NOW }));
}, 60_000);
afterAll(async () => db.close());

describe('plan versions (TST-ADM-006, T-0932)', () => {
  let first: PlanVersionView;

  it('support cannot propose; finance proposes, the proposer cannot approve (409), and no one joins until B approves; then a new membership quotes the price', async () => {
    expect((await call(SUPPORT, 'POST', '/admin/plans', proposal())).status).toBe(403);
    const r = await call(A, 'POST', '/admin/plans', proposal());
    expect(r.status).toBe(201);
    first = r.body as PlanVersionView;
    expect(first).toMatchObject({ planCode: 'club-il', name: 'Zuz Israel', version: 1, market: 'IL', price: { minor: '18000', currency: 'ILS' }, termMonths: 10, fxMarkupBps: 75, state: 'proposed', offered: false, proposedBy: staffOf(db, 'finance-a').staffId, approval: { status: 'awaiting_second_approval', approvals: 1 } });
    await expect(join()).rejects.toMatchObject({ code: 'NOT_FOUND' });

    const self = await call(A, 'POST', '/admin/plans/club-il/versions/1/approve');
    expect([self.status, (self.body as { code: string }).code]).toEqual([409, 'IDEMPOTENCY_CONFLICT']);
    expect((await call(SUPPORT, 'POST', '/admin/plans/club-il/versions/1/approve')).status).toBe(403);

    const approved = await call(B, 'POST', '/admin/plans/club-il/versions/1/approve');
    expect(approved.body).toMatchObject({ state: 'active', offered: true, decidedAt: NOW.toISOString(), approval: { status: 'approved', approvals: 2 } });
    const m = await join();
    expect(m).toMatchObject({ planCode: 'club-il', planVersion: 1, termMonths: 10, price: money(18_000n, 'ILS') });
    const audit = await db.query<{ action: string; subject: string }>(`select action, subject from audit.entry where action = 'plan_version.activate'`);
    expect(audit.rows).toEqual([{ action: 'plan_version.activate', subject: 'club-il:1' }]);
    // Decided once: approving again is a conflict.
    expect((await call(B, 'POST', '/admin/plans/club-il/versions/1/approve')).status).toBe(409);
  });

  it('a newer version supersedes the older for new members; a member on the earlier version keeps theirs; a version is never edited', async () => {
    const before = await join();
    const v2 = (await call(A, 'POST', '/admin/plans', proposal({ name: 'Ignored: the plan keeps its name', price: { minor: '21000', currency: 'ILS' }, reason: 'Second year price' }))).body as PlanVersionView;
    expect(v2).toMatchObject({ version: 2, name: 'Zuz Israel', state: 'proposed', offered: false });
    await call(B, 'POST', '/admin/plans/club-il/versions/2/approve');
    expect(await join()).toMatchObject({ planVersion: 2, price: money(21_000n, 'ILS') });
    expect(await app.services.memberships.get(before.id)).toMatchObject({ planVersion: 1, price: money(18_000n, 'ILS') });
    const list = ((await call(SUPPORT, 'GET', '/admin/plans')).body as { items: PlanVersionView[] }).items.filter((v) => v.planCode === 'club-il');
    expect(list.map((v) => [v.version, v.state, v.offered])).toEqual([
      [2, 'active', true],
      [1, 'active', false],
    ]);
    // The app's role may decide a version but never reprice one.
    await db.asRole('club_app', async (role) => expect(role.query(`update billing.plan_version set price_minor = 1 where plan_code = 'club-il'`)).rejects.toMatchObject({ code: '42501' }));
  });

  it('a bad price, term or currency answers 422 and stores nothing', async () => {
    const bad = [
      proposal({ price: { minor: '0', currency: 'ILS' } }),
      proposal({ price: { minor: '-100', currency: 'ILS' } }),
      proposal({ price: { minor: '10000001', currency: 'ILS' } }),
      proposal({ price: { minor: '18000', currency: 'USD' } }),
      proposal({ market: 'US' }),
      proposal({ termMonths: 0 }),
      proposal({ termMonths: 13 }),
      proposal({ termMonths: 2.5 }),
      proposal({ entitlements: { 'esim.dataGb': { limit: 'five', unit: 'gb', period: 'month' } } }),
      proposal({ planCode: 'Club IL' }),
      proposal({ reason: ' ' }),
      proposal({ effectiveFrom: 'soon' }),
    ];
    const count = async () => (await db.query<{ n: number }>('select count(*)::int as n from billing.plan_version')).rows[0]!.n;
    const n = await count();
    for (const body of bad) {
      const r = await call(A, 'POST', '/admin/plans', body);
      expect([r.status, (r.body as { code: string }).code], JSON.stringify(body)).toEqual([422, 'VALIDATION_FAILED']);
    }
    expect(await count()).toBe(n);
  });

  it('a rejected version is never offered, and cannot be approved afterwards', async () => {
    const v = (await call(A, 'POST', '/admin/plans', proposal({ planCode: 'club-us', name: 'Zuz US', market: 'US', price: { minor: '4900', currency: 'USD' }, reason: 'US launch' }))).body as PlanVersionView;
    expect((await call(B, 'POST', `/admin/plans/club-us/versions/${v.version}/reject`, { reason: '' })).status).toBe(422);
    expect((await call(B, 'POST', `/admin/plans/club-us/versions/${v.version}/reject`, { reason: 'Price not agreed yet' })).body).toMatchObject({ state: 'rejected', offered: false, approval: { status: 'rejected' } });
    expect((await call(B, 'POST', `/admin/plans/club-us/versions/${v.version}/approve`)).status).toBe(409);
    await expect(join('club-us')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect((await call(B, 'POST', '/admin/plans/club-us/versions/99/approve')).status).toBe(404);
    expect((await call(B, 'POST', '/admin/plans/NOPE/versions/1/approve')).status).toBe(404);
  });
});

describe('the approval and its effect are one (T-1894)', () => {
  const finance = () => ({ partyId: uuidv7(NOW), role: 'finance', subject: `auth0|${uuidv7(NOW)}` });
  const catalogue = () => new PlanCatalogue(db, new PlanService(db), app.services.approvals, app.services.audit);
  const propose = async () => (await catalogue().propose(parseVersion(proposal({ planCode: 'club-t1894' }), NOW), finance(), NOW)).version.version;
  const state = async (version: number) => {
    const req = (await app.services.approvals.find('plan_version', approvalSubject('club-t1894', version)))!;
    return {
      version: (await catalogue().get('club-t1894', version, NOW))!.state,
      request: req.status,
      decisions: (await db.query('select 1 from ops.approval_decision where request_id = $1', [req.id])).rows.length,
      audit: (await db.query(`select 1 from audit.entry where action = 'plan_version.activate' and subject = $1`, [`club-t1894:${version}`])).rows.length,
    };
  };
  const open = { version: 'proposed', request: 'awaiting_second_approval', decisions: 1, audit: 0 };
  const done = { version: 'active', request: 'approved', decisions: 2, audit: 1 };
  const approve = (v: number, by = finance(), now = NOW) => catalogue().approve('club-t1894', v, by, now);
  const reject = (v: number, by = finance(), now = NOW) => catalogue().reject('club-t1894', v, by, 'No', now);
  async function failing(event: 'insert' | 'update', table: string, work: () => Promise<void>): Promise<void> {
    await db.query(`create or replace function public.t1894_fail() returns trigger language plpgsql as $$ begin raise exception 't1894 injected'; end $$`);
    await db.query(`create trigger t1894_fail before ${event} on ${table} for each row execute function public.t1894_fail()`);
    try {
      await work();
    } finally {
      await db.query(`drop trigger t1894_fail on ${table}`);
    }
  }

  it.each([['insert', 'audit.entry'], ['update', 'billing.plan_version']] as const)('a failing %s on %s leaves the proposal open; the same approver then activates it once', async (event, table) => {
    const v = await propose();
    const by = finance();
    await failing(event, table, async () => expect(approve(v, by)).rejects.toThrow('t1894 injected'));
    expect(await state(v)).toEqual(open);
    await approve(v, by);
    expect(await state(v)).toEqual(done);
    await expect(approve(v, by)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await state(v)).toEqual(done);
  });

  it('a failed rejection leaves the proposal open; the same person then rejects it', async () => {
    const v = await propose();
    const by = finance();
    await failing('update', 'billing.plan_version', async () => expect(reject(v, by)).rejects.toThrow('t1894 injected'));
    expect(await state(v)).toEqual(open);
    await reject(v, by);
    expect(await state(v)).toEqual({ version: 'rejected', request: 'rejected', decisions: 2, audit: 0 });
  });

  it.each(['approve', 'reject'] as const)('%s of a request past its time is refused and it reads as expired', async (what) => {
    const v = await propose();
    const later = new Date(NOW.getTime() + 8 * 86_400_000);
    await expect(what === 'approve' ? approve(v, finance(), later) : reject(v, finance(), later)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await state(v)).toEqual({ ...open, request: 'expired' });
  });

  it.each(['approve', 'reject'] as const)('%s of a version that stopped being the one proposed leaves the request open', async (what) => {
    const v = await propose();
    const find = app.services.approvals.find.bind(app.services.approvals);
    const spy = vi.spyOn(app.services.approvals, 'find').mockImplementationOnce(async (kind, subject) => {
      await db.query(`update billing.plan_version set state = 'rejected' where plan_code = 'club-t1894' and version = $1`, [v]);
      return find(kind, subject);
    });
    await expect(what === 'approve' ? approve(v) : reject(v)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    spy.mockRestore();
    expect(await state(v)).toEqual({ ...open, version: 'rejected' });
  });

  it('a first approval of a request that holds no decision does not complete it, and offers nothing', async () => {
    const skip = vi.spyOn(app.services.approvals, 'decide').mockImplementationOnce(async (id, _by, _decision, _now, opts) => (await app.services.approvals.get(id, opts.tx))!);
    const v = await propose();
    skip.mockRestore();
    expect(await state(v)).toEqual({ ...open, decisions: 0 });
    expect(await approve(v)).toMatchObject({ version: { state: 'proposed' }, approval: { status: 'awaiting_second_approval' } });
    expect(await state(v)).toEqual(open);
  });
});

describe('a proposal is written whole (T-1990)', () => {
  async function failing(event: 'insert' | 'update', table: string, work: () => Promise<void>): Promise<void> {
    await db.query(`create or replace function public.t1940_fail() returns trigger language plpgsql as $$ begin raise exception 't1940 injected'; end $$`);
    await db.query(`create trigger t1940_fail before ${event} on ${table} for each row execute function public.t1940_fail()`);
    try {
      await work();
    } finally {
      await db.query(`drop trigger t1940_fail on ${table}`);
    }
  }

  it.each([['insert', 'billing.plan'], ['insert', 'billing.plan_version'], ['insert', 'ops.approval_request'], ['update', 'billing.plan_version'], ['insert', 'ops.approval_decision']] as const)('a failing %s on %s leaves nothing of the proposal, and the same call then succeeds', async (event, table) => {
    const by = { partyId: uuidv7(NOW), role: 'finance', subject: 'auth0|t1940' };
    const planCode = `club-t1940-${event}-${table.replace(/[._]/g, '-')}`;
    const propose = () => new PlanCatalogue(db, new PlanService(db), app.services.approvals, app.services.audit).propose(parseVersion(proposal({ planCode }), NOW), by, NOW);
    const left = async () =>
      (await db.query<{ plans: number; versions: number; requests: number; decisions: number }>(`select (select count(*)::int from billing.plan) as plans, (select count(*)::int from billing.plan_version) as versions, (select count(*)::int from ops.approval_request) as requests, (select count(*)::int from ops.approval_decision) as decisions`)).rows[0]!;
    const before = await left();
    await failing(event, table, async () => expect(propose()).rejects.toThrow('t1940 injected'));
    expect(await left()).toEqual(before);
    const { version, approval } = await propose();
    expect(version).toMatchObject({ planCode, version: 1, state: 'proposed', offered: false });
    expect(approval).toMatchObject({ status: 'awaiting_second_approval', approvals: 1 });
    expect((await db.query('select approval_id from billing.plan_version where plan_code = $1', [planCode])).rows).toEqual([{ approval_id: approval.id }]);
    expect(await left()).toEqual({ plans: before.plans + 1, versions: before.versions + 1, requests: before.requests + 1, decisions: before.decisions + 1 });
  });
});

describe('one person approves their own proposal outside production (T-2322)', () => {
  it('refused where two people are needed; in staging it offers the version, and the audit says so', async () => {
    const v = (await call(A, 'POST', '/admin/plans', proposal({ planCode: 'club-t2322' }))).body as PlanVersionView;
    const own = await approveOwn(app, db, () => call(A, 'POST', `/admin/plans/club-t2322/versions/${v.version}/approve`));
    expect(own).toMatchObject({ alone: [409, 409, 409], done: { status: 200, body: { state: 'active' } }, audited: ['plan_version.activate'] });
  });
});
