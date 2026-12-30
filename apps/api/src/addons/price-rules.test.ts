// TST-MKT-002 rules from the admin API (T-0928): Zuz finance proposes an add-on price rule and a second finance
// member activates it; until then it prices nothing. Support cannot propose; the proposer cannot approve; a bad
// pattern, margin, floor, kind or missing reason answers 422; a rejected rule never activates. Once active, the
// rule prices the eSIM vendor's plans the way the catalogue sync reads it.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { money, uuidv7, type Currency } from '@zuz/domain';
import { SimulatorHost } from '@zuz/simulators';
import { staffFor, staffOf, stepUpHeaders } from '../test-staff.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { createApp, type App } from '../app.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { priceFor, type PriceRule } from './pricing.ts';
import { approvalSubject, parseRule, PriceRules, type PriceRuleView } from './price-rules.ts';
import { approvalsAsGiven, approveOwn } from '../test-approvals.ts';

let db: TestDatabase;
let app: App;
let privateKey: CryptoKey;
const NOW = new Date('2026-11-10T09:00:00Z');
const A = { sub: 'finance-a', roles: ['finance'] };
const B = { sub: 'finance-b', roles: ['finance'] };
const SUPPORT = { sub: 'support-1', roles: ['support'] };

const token = (sub: string, roles: string[]) =>
  staffFor(db, sub, roles, { key: privateKey, now: NOW }).then((x) => x.token(NOW));
const call = async (who: { sub: string; roles: string[] }, method: string, url: string, body?: unknown) =>
  dispatch(app, { method, url: `/v1${url}`, headers: await stepUpHeaders(app.services.identity, { authorization: `Bearer ${await token(who.sub, who.roles)}` }, NOW), rawBody: body === undefined ? '' : JSON.stringify(body), now: NOW });
const esimRule = (over: Record<string, unknown> = {}) => ({ kind: 'esim', provider: 'simulator', skuPattern: '^IL-', marginBps: 2500, floor: { minor: '0', currency: 'USD' }, roundTo99: true, priority: 10, reason: 'Launch margin for Israel eSIMs', ...over });

/** The rules as the catalogue sync reads them (apps/worker/src/catalogue/sync.ts): active only. */
async function activeRules(): Promise<PriceRule[]> {
  const r = await db.query<{ id: string; kind: PriceRule['kind']; provider: string; sku_pattern: string; margin_bps: number; floor_minor: string; currency: Currency; round_to_99: boolean; priority: number }>('select * from addons.price_rule where active order by priority');
  return r.rows.map((x) => ({ id: x.id, kind: x.kind, provider: x.provider, skuPattern: new RegExp(x.sku_pattern), marginBps: BigInt(x.margin_bps), floor: money(BigInt(x.floor_minor), x.currency), roundTo99: x.round_to_99, priority: x.priority }));
}

beforeAll(async () => {
  db = await createTestDatabase();
  const pair = await generateKeyPair('ES256');
  privateKey = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' };
  app = approvalsAsGiven(createApp({ db, registry: new SimulatorHost().registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', staffJwks: [jwk], clock: () => NOW }));
}, 60_000);
afterAll(async () => db.close());

describe('add-on price rules (TST-MKT-002, T-0928)', () => {
  let proposed: PriceRuleView;

  it('support cannot propose; finance proposes, and the rule is inactive and prices nothing', async () => {
    expect((await call(SUPPORT, 'POST', '/admin/price-rules', esimRule())).status).toBe(403);
    const r = await call(A, 'POST', '/admin/price-rules', esimRule());
    expect(r.status).toBe(201);
    proposed = r.body as PriceRuleView;
    expect(r.body).toMatchObject({ kind: 'esim', provider: 'simulator', skuPattern: '^IL-', marginBps: 2500, state: 'proposed', proposedBy: staffOf(db, 'finance-a').staffId, approval: { status: 'awaiting_second_approval', approvals: 1 } });
    expect(await activeRules()).toEqual([]);
    expect(priceFor(await activeRules(), 'esim', 'simulator', 'IL-5GB-30D', money(950n, 'USD'))).toBeUndefined();
  });

  it('the proposer cannot approve; a second finance member activates it, audited, and it prices the vendor\'s plans', async () => {
    const self = await call(A, 'POST', `/admin/price-rules/${proposed.id}/approve`);
    expect(self.status).toBe(409);
    const r = await call(B, 'POST', `/admin/price-rules/${proposed.id}/approve`);
    expect(r.body).toMatchObject({ state: 'active', activatedAt: NOW.toISOString(), approval: { status: 'approved' } });
    const audit = await db.query<{ action: string }>(`select action from audit.entry where action = 'price_rule.activate'`);
    expect(audit.rows).toHaveLength(1);
    // $9.50 cost + 25% is $11.875, $11.88 in cents; rounded up to .99 it is $11.99.
    expect(priceFor(await activeRules(), 'esim', 'simulator', 'IL-5GB-30D', money(950n, 'USD'))?.price.minor).toBe(1199n);
    expect(priceFor(await activeRules(), 'esim', 'simulator', 'US-5GB', money(950n, 'USD'))).toBeUndefined();
    expect((await call(B, 'POST', `/admin/price-rules/${proposed.id}/approve`)).status).toBe(409);
    expect(((await call(SUPPORT, 'GET', '/admin/price-rules')).body as { items: PriceRuleView[] }).items.map((i) => i.state)).toEqual(['active']);
  });

  it('a bad pattern, margin, floor, kind or provider, or no reason, answers 422 and writes nothing', async () => {
    for (const bad of [{ skuPattern: '(' }, { marginBps: 20_001 }, { marginBps: 12.5 }, { floor: { minor: '-1', currency: 'USD' } }, { floor: { minor: '100', currency: 'EUR' } }, { kind: 'flights' }, { provider: 'Sim Provider' }, { reason: ' ' }, { priority: 0 }]) {
      expect((await call(A, 'POST', '/admin/price-rules', esimRule(bad))).status, JSON.stringify(bad)).toBe(422);
    }
    expect((await db.query('select 1 from addons.price_rule')).rows).toHaveLength(1);
  });

  it('a rejected rule never activates, and a decided rule takes no more decisions', async () => {
    const r = (await call(A, 'POST', '/admin/price-rules', esimRule({ marginBps: 9000, reason: 'Too high, on purpose' }))).body as PriceRuleView;
    expect((await call(B, 'POST', `/admin/price-rules/${r.id}/reject`, {})).status).toBe(422);
    expect((await call(B, 'POST', `/admin/price-rules/${r.id}/reject`, { reason: 'Margin above policy' })).body).toMatchObject({ state: 'rejected' });
    expect((await call(B, 'POST', `/admin/price-rules/${r.id}/approve`)).status).toBe(409);
    expect((await activeRules()).map((x) => x.id)).toEqual([proposed.id]);
    expect((await call(B, 'POST', '/admin/price-rules/not-a-rule/approve')).status).toBe(404);
  });
});

describe('the approval and its effect are one (T-1894)', () => {
  const finance = () => ({ partyId: uuidv7(NOW), role: 'finance', subject: `auth0|${uuidv7(NOW)}` });
  const rules = () => new PriceRules(db, app.services.approvals, app.services.audit);
  const propose = async () => (await rules().propose(parseRule(esimRule({ reason: 'T-1894' })), finance(), NOW)).rule.id;
  const state = async (id: string) => {
    const req = (await app.services.approvals.find('price_rule', approvalSubject(id)))!;
    return {
      rule: (await rules().get(id))!.state,
      request: req.status,
      decisions: (await db.query('select 1 from ops.approval_decision where request_id = $1', [req.id])).rows.length,
      audit: (await db.query(`select 1 from audit.entry where action = 'price_rule.activate' and payload->>'ruleId' = $1`, [id])).rows.length,
    };
  };
  const open = { rule: 'proposed', request: 'awaiting_second_approval', decisions: 1, audit: 0 };
  const done = { rule: 'active', request: 'approved', decisions: 2, audit: 1 };
  async function failing(event: 'insert' | 'update', table: string, work: () => Promise<void>): Promise<void> {
    await db.query(`create or replace function public.t1894_fail() returns trigger language plpgsql as $$ begin raise exception 't1894 injected'; end $$`);
    await db.query(`create trigger t1894_fail before ${event} on ${table} for each row execute function public.t1894_fail()`);
    try {
      await work();
    } finally {
      await db.query(`drop trigger t1894_fail on ${table}`);
    }
  }

  it.each([['insert', 'audit.entry'], ['update', 'addons.price_rule']] as const)('a failing %s on %s leaves the proposal open; the same approver then activates it once', async (event, table) => {
    const id = await propose();
    const by = finance();
    await failing(event, table, async () => expect(rules().approve(id, by, NOW)).rejects.toThrow('t1894 injected'));
    expect(await state(id)).toEqual(open);
    await rules().approve(id, by, NOW);
    expect(await state(id)).toEqual(done);
    await expect(rules().approve(id, by, NOW)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await state(id)).toEqual(done);
  });

  it('a failed rejection leaves the proposal open; the same person then rejects it', async () => {
    const id = await propose();
    const by = finance();
    await failing('update', 'addons.price_rule', async () => expect(rules().reject(id, by, 'No', NOW)).rejects.toThrow('t1894 injected'));
    expect(await state(id)).toEqual(open);
    await rules().reject(id, by, 'No', NOW);
    expect(await state(id)).toEqual({ rule: 'rejected', request: 'rejected', decisions: 2, audit: 0 });
  });

  it.each(['approve', 'reject'] as const)('%s of a request past its time is refused and it reads as expired', async (what) => {
    const id = await propose();
    const later = new Date(NOW.getTime() + 8 * 86_400_000);
    await expect(what === 'approve' ? rules().approve(id, finance(), later) : rules().reject(id, finance(), 'No', later)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await state(id)).toEqual({ ...open, request: 'expired' });
  });

  it.each(['approve', 'reject'] as const)('%s of a rule that stopped being the one proposed leaves the request open', async (what) => {
    const id = await propose();
    const find = app.services.approvals.find.bind(app.services.approvals);
    const spy = vi.spyOn(app.services.approvals, 'find').mockImplementationOnce(async (kind, subject) => {
      await db.query('update addons.price_rule set rejected_at = $2 where id = $1', [id, NOW]);
      return find(kind, subject);
    });
    await expect(what === 'approve' ? rules().approve(id, finance(), NOW) : rules().reject(id, finance(), 'No', NOW)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    spy.mockRestore();
    expect(await state(id)).toEqual({ ...open, rule: 'rejected' });
  });

  it('a first approval of a request that holds no decision does not complete it, and activates nothing', async () => {
    const skip = vi.spyOn(app.services.approvals, 'decide').mockImplementationOnce(async (id, _by, _decision, _now, opts) => (await app.services.approvals.get(id, opts.tx))!);
    const id = await propose();
    skip.mockRestore();
    expect(await state(id)).toEqual({ ...open, decisions: 0 });
    expect(await rules().approve(id, finance(), NOW)).toMatchObject({ rule: { state: 'proposed' }, approval: { status: 'awaiting_second_approval' } });
    expect(await state(id)).toEqual(open);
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

  it.each([['insert', 'addons.price_rule'], ['insert', 'ops.approval_request'], ['update', 'addons.price_rule'], ['insert', 'ops.approval_decision']] as const)('a failing %s on %s leaves nothing of the proposal, and the same call then succeeds', async (event, table) => {
    const by = { partyId: uuidv7(NOW), role: 'finance', subject: 'auth0|t1940' };
    const propose = () => new PriceRules(db, app.services.approvals, app.services.audit).propose(parseRule(esimRule({ reason: 'T-1990' })), by, NOW);
    const left = async () => (await db.query<{ rules: number; requests: number; decisions: number }>(`select (select count(*)::int from addons.price_rule) as rules, (select count(*)::int from ops.approval_request) as requests, (select count(*)::int from ops.approval_decision) as decisions`)).rows[0]!;
    const before = await left();
    await failing(event, table, async () => expect(propose()).rejects.toThrow('t1940 injected'));
    expect(await left()).toEqual(before);
    const { rule, approval } = await propose();
    expect(rule).toMatchObject({ state: 'proposed', reason: 'T-1990' });
    expect(approval).toMatchObject({ status: 'awaiting_second_approval', approvals: 1 });
    expect((await db.query('select approval_id from addons.price_rule where id = $1', [rule.id])).rows).toEqual([{ approval_id: approval.id }]);
    expect(await left()).toEqual({ rules: before.rules + 1, requests: before.requests + 1, decisions: before.decisions + 1 });
  });
});

describe('one person approves their own proposal outside production (T-2322)', () => {
  it('refused where two people are needed; in staging it activates the rule, and the audit says so', async () => {
    const { id } = (await call(A, 'POST', '/admin/price-rules', esimRule({ skuPattern: '^T2322-' }))).body as PriceRuleView;
    const own = await approveOwn(app, db, () => call(A, 'POST', `/admin/price-rules/${id}/approve`));
    expect(own).toMatchObject({ alone: [409, 409, 409], done: { status: 200, body: { state: 'active' } }, audited: ['price_rule.activate'] });
  });
});
