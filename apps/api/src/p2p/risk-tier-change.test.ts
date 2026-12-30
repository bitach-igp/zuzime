// T-1911 (TST-ADM-007, REQ-ADM-007): a member's risk tier changes only when one compliance person proposes it and a
// different one approves. A raise is refused, at the proposal and at the approval, while the account is closed, a
// recovery hold runs, a screening or monitoring alert is not cleared, or the identity check is below the tier asked for.
// The two-connection probes are in risk-tier-change.pg.test.ts.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { ApprovalService } from '../approvals/service.ts';
import { AuditService, type AuditInput } from '../audit/service.ts';
import { BillingSimulator } from '@zuz/ports';
import { EntitlementService } from '../billing/entitlements.ts';
import { MembershipService } from '../billing/memberships.ts';
import { PlanService } from '../billing/plans.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { P2pLimitService, type RiskTier } from './limits.ts';
import { RiskTierChange, RISK_TIER_FLAG, type RaiseBlock } from './risk-tier-change.ts';

let db: TestDatabase;
let approvals: ApprovalService;
let audit: AuditService;
let limits: P2pLimitService;
let tiers: RiskTierChange;
const NOW = new Date('2026-11-10T09:00:00Z');
const DAY = 86_400_000;
const later = (ms: number): Date => new Date(NOW.getTime() + ms);
const alice = { partyId: uuidv7(NOW), role: 'compliance' };
const bruno = { partyId: uuidv7(NOW), role: 'compliance' };
const carla = { partyId: uuidv7(NOW), role: 'compliance' };
const flagsOn = () => new StaticFlags(undefined, { [RISK_TIER_FLAG]: true });
const service = (over: { flags?: StaticFlags; audit?: AuditService } = {}) => new RiskTierChange({ db, approvals, audit: over.audit ?? audit, limits, flags: over.flags ?? flagsOn() });

beforeAll(async () => {
  db = await createTestDatabase();
  approvals = new ApprovalService(db);
  audit = new AuditService(db);
  const plans = new PlanService(db);
  limits = new P2pLimitService(db, new MembershipService(db, plans, new BillingSimulator()), new EntitlementService(db, plans), plans);
  tiers = service();
  for (const s of [alice, bruno, carla]) await staff(s.partyId);
}, 60_000);
afterAll(async () => db.close());

let n = 0;
/** An active staff account with the compliance role. */
async function staff(id: string): Promise<void> {
  await db.query(`insert into identity.staff_account (id, display_name, email_sealed, email_index, status, created_via, created_at, status_changed_at) values ($1, 'Staff', $2, $2, 'active', 'invite', $3, $3)`, [id, Buffer.from(id), NOW]);
  await db.query(`insert into identity.staff_role (id, staff_id, role, granted_at, approval_id) values ($1, $2, 'compliance', $3, $4)`, [uuidv7(), id, NOW, uuidv7()]);
}
async function member(opts: { kyc?: 'none' | 'T1' | 'T2'; tier?: RiskTier; partyId?: string } = {}): Promise<string> {
  const partyId = opts.partyId ?? uuidv7(NOW);
  n += 1;
  await db.query(`insert into identity.user_account (party_id, phone_index, phone_sealed, status, roles, created_at) values ($1, $2, $2, 'active', '{}', $3)`, [partyId, Buffer.from(`t1911-${n}-${partyId}`), NOW]);
  const kyc = opts.kyc ?? 'T2';
  if (kyc !== 'none') await check(partyId, kyc);
  if (opts.tier) await limits.setTier(partyId, opts.tier, 'system', 'seed', NOW);
  return partyId;
}
const check = (partyId: string, tier: 'T1' | 'T2', status = 'approved') =>
  db.query(`insert into identity.kyc_session (session_id, party_id, tier, market, provider, status, started_at, expires_at) values ($1, $2, $3, 'IL', 'simulator', $4, $5, $5)`, [`k-${uuidv7()}`, partyId, tier, status, NOW]);
const alert = (partyId: string, kind = 'velocity', disposition: string | null = null, status = 'open') =>
  db.query(`insert into ops.case (id, kind, dedupe_key, severity, status, payload, opened_at, disposition) values ($1, $2, $3, 'high', $4, $5, $6, $7)`, [uuidv7(), kind, `t1911-${uuidv7()}`, status, JSON.stringify({ partyId, summary: 'quoted member text' }), NOW, disposition]);
const hold = (partyId: string, until: Date) => db.query(`insert into identity.restriction (party_id, until, reason) values ($1, $2, 'otp_recovery')`, [partyId, until]);
const close = (partyId: string) => db.query(`update identity.user_account set status = 'closed' where party_id = $1`, [partyId]);

/** Everything a proposal or a decision may write about one member. */
async function written(partyId: string) {
  const tier = (await db.query('select tier, set_by, reason from ops.risk_tier where party_id = $1', [partyId])).rows;
  const requests = (await db.query(`select id, status from ops.approval_request where kind = 'risk_tier_change' and payload->>'partyId' = $1 order by created_at, id`, [partyId])).rows;
  const decisions = (await db.query(`select d.decided_by, d.decision from ops.approval_decision d join ops.approval_request r on r.id = d.request_id where r.payload->>'partyId' = $1 order by d.at, d.id`, [partyId])).rows;
  const entries = (await audit.list(partyId)).map((e) => e.action);
  return { tier, requests, decisions, entries };
}
const blocked = (codes: RaiseBlock[]) => ({ code: 'IDEMPOTENCY_CONFLICT', extra: { blockedBy: codes } });
const conflict = { code: 'IDEMPOTENCY_CONFLICT' };
const forbidden = { code: 'FORBIDDEN' };

describe('a tier changes by two people (T-1911, TST-ADM-007)', () => {
  it('a proposal changes nothing; a second compliance person moves the tier, the send limit follows in both currencies, and both steps are audited', async () => {
    const m = await member({ kyc: 'T1' });
    const p = await tiers.propose(m, 'standard', '  verified in person  ', alice, NOW);
    expect(p).toEqual({ id: p.id, partyId: m, from: 'new', to: 'standard', reason: 'verified in person', proposedBy: alice.partyId, status: 'awaiting_second_approval', expiresAt: later(7 * DAY).toISOString() });
    expect(await limits.tierOf(m)).toBe('new');
    await expect(limits.check(m, money(500_000n, 'ILS'), NOW)).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' });

    const done = await tiers.approve(p.id, bruno, later(1000));
    expect(done).toMatchObject({ id: p.id, status: 'approved', to: 'standard' });
    expect((await written(m)).tier).toEqual([{ tier: 'standard', set_by: bruno.partyId, reason: 'verified in person' }]);
    expect((await limits.check(m, money(500_000n, 'ILS'), NOW)).risk.limit).toEqual(money(500_000n, 'ILS'));
    expect((await limits.check(m, money(150_000n, 'USD'), NOW)).risk.limit).toEqual(money(150_000n, 'USD'));

    const entries = (await audit.list(m)).reverse();
    expect(entries.map((e) => [e.action, e.actorId, e.actorRole, e.reason])).toEqual([
      ['risk_tier.proposed', alice.partyId, 'compliance', 'verified in person'],
      ['risk_tier.approved', bruno.partyId, 'compliance', 'verified in person'],
    ]);
    expect(entries[0]!.payload).toEqual({ from: 'new', to: 'standard', requestId: p.id });
    expect(entries[1]!.payload).toEqual({ from: 'new', to: 'standard', requestId: p.id, proposedBy: alice.partyId });
    expect(await audit.verify()).toMatchObject({ ok: true });
  });

  it('the proposer, an admin, finance and the member concerned cannot approve or reject, and nothing changes', async () => {
    const officer = await member();
    const p = await tiers.propose(officer, 'standard', 'why', alice, NOW);
    const before = await written(officer);
    const others = [alice, { partyId: uuidv7(), role: 'admin' }, { partyId: uuidv7(), role: 'finance' }, { partyId: officer, role: 'compliance' }];
    for (const by of others) {
      await expect(tiers.approve(p.id, by, later(1000))).rejects.toMatchObject(forbidden);
      await expect(tiers.reject(p.id, 'no', by, later(1000))).rejects.toMatchObject(forbidden);
    }
    expect(await written(officer)).toEqual(before);
  });

  it('nobody but compliance proposes, and nobody proposes for themself', async () => {
    const m = await member();
    for (const by of [{ partyId: uuidv7(), role: 'admin' }, { partyId: m, role: 'compliance' }]) {
      await expect(tiers.propose(m, 'standard', 'why', by, NOW)).rejects.toMatchObject(forbidden);
    }
    expect(await written(m)).toEqual({ tier: [], requests: [], decisions: [], entries: [] });
  });

  it('a second compliance person rejects: the tier stays and the rejection is audited with its own reason', async () => {
    const m = await member();
    const p = await tiers.propose(m, 'trusted', 'long standing', alice, NOW);
    await expect(tiers.reject(p.id, '  ', bruno, later(1000))).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(tiers.reject(p.id, 'x'.repeat(501), bruno, later(1000))).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(await tiers.reject(p.id, 'not yet', bruno, later(1000))).toMatchObject({ status: 'rejected' });
    expect(await limits.tierOf(m)).toBe('new');
    const [last] = await audit.list(m, 1);
    expect(last).toMatchObject({ action: 'risk_tier.rejected', actorId: bruno.partyId, reason: 'not yet', payload: { from: 'new', to: 'trusted', requestId: p.id, proposedBy: alice.partyId } });
  });

  it('a request that the proposer never decided is not applied by one person', async () => {
    const m = await member();
    const req = await approvals.request({ kind: 'risk_tier_change', subject: `risk-tier:${m}:bare`, scope: 'platform', requestedBy: alice, payload: { partyId: m, from: 'new', to: 'standard', reason: 'why' } }, NOW);
    expect(await tiers.approve(req.id, bruno, later(1000))).toMatchObject({ status: 'awaiting_second_approval' });
    expect(await limits.tierOf(m)).toBe('new');
  });

  it('the input is checked: the reason, the tier, the member and the proposal', async () => {
    const m = await member();
    for (const reason of ['', '   ', 'x'.repeat(501), 7]) await expect(tiers.propose(m, 'standard', reason, alice, NOW)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    for (const to of ['gold', 'new', undefined]) await expect(tiers.propose(m, to, 'why', alice, NOW)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    for (const id of [uuidv7(), 'nobody']) {
      await expect(tiers.propose(id, 'standard', 'why', alice, NOW)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(tiers.view(id, NOW)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(tiers.approve(id, bruno, NOW)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(tiers.reject(id, 'no', bruno, NOW)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    }
    const other = await approvals.request({ kind: 'payout', subject: `payout:${m}`, scope: 'platform', requestedBy: alice }, NOW);
    await expect(tiers.approve(other.id, bruno, NOW)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(tiers.reject(other.id, 'no', bruno, NOW)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect((await written(m)).requests).toEqual([]);
    expect((await tiers.propose(m, 'standard', 'x'.repeat(500), alice, NOW)).reason).toHaveLength(500);
  });

  it('the same key answers the same proposal; the same key with another tier, reason or person is refused', async () => {
    const m = await member();
    const p = await tiers.propose(m, 'standard', 'why', alice, NOW, 'key-0000-1');
    expect(await tiers.propose(m, 'standard', 'why', alice, later(1000), 'key-0000-1')).toEqual(p);
    for (const [to, reason, by] of [['trusted', 'why', alice], ['standard', 'other', alice], ['standard', 'why', carla]] as const) {
      await expect(tiers.propose(m, to, reason, by, later(1000), 'key-0000-1')).rejects.toMatchObject(conflict);
    }
    await tiers.approve(p.id, bruno, later(2000));
    expect(await tiers.propose(m, 'standard', 'why', alice, later(3000), 'key-0000-1')).toMatchObject({ id: p.id, status: 'approved' });
    expect(await tiers.propose(m, 'standard', 'why', alice, later(8 * DAY), 'key-0000-1')).toMatchObject({ id: p.id, status: 'approved' });
    expect((await written(m)).entries).toHaveLength(2);
  });

  it('view and list: the tier and who set it, the limits of each tier, what stops a raise to the next one, and the open proposals', async () => {
    const m = await member({ kyc: 'none' });
    expect(await tiers.view(m, NOW)).toEqual({
      tier: 'new',
      limits: {
        new: { ILS: money(100_000n, 'ILS'), USD: money(30_000n, 'USD') },
        standard: { ILS: money(500_000n, 'ILS'), USD: money(150_000n, 'USD') },
        trusted: { ILS: money(2_000_000n, 'ILS'), USD: money(600_000n, 'USD') },
      },
      raiseBlockedBy: ['kyc_level'],
    });
    await check(m, 'T1');
    const p = await tiers.propose(m, 'standard', 'why', alice, NOW);
    expect(await tiers.view(m, NOW)).toMatchObject({ raiseBlockedBy: [], open: p });
    await tiers.approve(p.id, bruno, later(1000));
    const view = await tiers.view(m, later(2000));
    expect(view).toMatchObject({ tier: 'standard', setBy: bruno.partyId, reason: 'why', setAt: later(1000).toISOString(), raiseBlockedBy: ['kyc_level'] });
    expect(view.open).toBeUndefined();
    const top = await member({ tier: 'trusted', kyc: 'none' });
    expect((await tiers.view(top, NOW)).raiseBlockedBy).toEqual([]);

    const first = await tiers.propose(await member(), 'standard', 'one', alice, later(9 * DAY));
    const second = await tiers.propose(await member(), 'trusted', 'two', carla, later(9 * DAY + 1000));
    const gone = await tiers.propose(await member(), 'trusted', 'three', alice, later(9 * DAY + 2000));
    await tiers.reject(gone.id, 'no', bruno, later(9 * DAY + 3000));
    expect(await tiers.list(later(9 * DAY + 4000))).toEqual([first, second]);
    expect(await tiers.list(later(16 * DAY + 500))).toEqual([second]);
  });
});

interface Stop {
  code: RaiseBlock;
  kyc?: 'none' | 'T1';
  apply: (partyId: string) => Promise<unknown>;
}

describe('what stops a raise', () => {
  const stops: [string, Stop][] = [
    ['a closed account', { code: 'account_closed', apply: close }],
    ['a running recovery hold', { code: 'recovery_hold', apply: (m) => hold(m, later(DAY)) }],
    ['an open sanctions alert', { code: 'open_alert', apply: (m) => alert(m, 'sanctions_hit') }],
    ['a structuring alert in review', { code: 'open_alert', apply: (m) => alert(m, 'structuring', 'in_review', 'investigating') }],
    ['an escalated velocity alert', { code: 'open_alert', apply: (m) => alert(m, 'velocity', 'escalated', 'investigating') }],
    ['an open identity review alert', { code: 'open_alert', apply: (m) => alert(m, 'kyc_manual_review') }],
    ['an identity check that is no longer approved', { code: 'kyc_level', apply: (m) => db.query(`update identity.kyc_session set status = 'rejected' where party_id = $1`, [m]) }],
  ];

  it.each(stops)('%s stops a proposal', async (_name, stop) => {
    const m = await member({ kyc: 'T1' });
    await stop.apply(m);
    await expect(tiers.propose(m, 'standard', 'why', alice, NOW)).rejects.toMatchObject(blocked([stop.code]));
    expect(await written(m)).toEqual({ tier: [], requests: [], decisions: [], entries: [] });
  });

  it.each(stops)('%s, arising after the proposal, stops the approval', async (_name, stop) => {
    const m = await member({ kyc: 'T1' });
    const p = await tiers.propose(m, 'standard', 'why', alice, NOW);
    await stop.apply(m);
    const before = await written(m);
    await expect(tiers.approve(p.id, bruno, later(1000))).rejects.toMatchObject(blocked([stop.code]));
    expect(await written(m)).toEqual(before);
  });

  it('a cleared alert, an alert that is not about screening or monitoring, another member\'s alert and an ended hold do not stop it', async () => {
    const m = await member();
    await alert(m, 'velocity', 'cleared', 'resolved');
    await alert(m, 'structuring', null, 'dismissed');
    await alert(m, 'recon_break');
    await alert(await member(), 'sanctions_hit');
    await hold(m, later(-1));
    const p = await tiers.propose(m, 'standard', 'why', alice, NOW);
    expect(await tiers.approve(p.id, bruno, later(1000))).toMatchObject({ status: 'approved' });
  });

  it('trusted needs a T2 check; standard takes T1 or T2', async () => {
    const t1 = await member({ kyc: 'T1' });
    await check(t1, 'T2', 'review');
    await expect(tiers.propose(t1, 'trusted', 'why', alice, NOW)).rejects.toMatchObject(blocked(['kyc_level']));
    expect(await tiers.propose(t1, 'standard', 'why', alice, NOW)).toMatchObject({ to: 'standard' });
    expect(await tiers.propose(await member({ kyc: 'T2' }), 'trusted', 'why', alice, NOW)).toMatchObject({ to: 'trusted' });
  });

  it('every reason that holds is named', async () => {
    const m = await member({ kyc: 'none' });
    await hold(m, later(DAY));
    await alert(m);
    await expect(tiers.propose(m, 'standard', 'why', alice, NOW)).rejects.toMatchObject(blocked(['recovery_hold', 'open_alert', 'kyc_level']));
  });

  it('a lowering passes with a hold, an alert and no identity check', async () => {
    const m = await member({ tier: 'trusted', kyc: 'none' });
    await hold(m, later(DAY));
    await alert(m);
    const p = await tiers.propose(m, 'new', 'precaution', alice, NOW);
    expect(await tiers.approve(p.id, bruno, later(1000))).toMatchObject({ status: 'approved' });
    expect(await limits.tierOf(m)).toBe('new');
  });

  it('a closed account stops a lowering too, at the proposal and at the approval', async () => {
    const m = await member({ tier: 'trusted' });
    const p = await tiers.propose(m, 'new', 'precaution', alice, NOW);
    await close(m);
    await expect(tiers.approve(p.id, bruno, later(1000))).rejects.toMatchObject(blocked(['account_closed']));
    await expect(tiers.propose(m, 'standard', 'why', alice, later(8 * DAY))).rejects.toMatchObject(blocked(['account_closed']));
    expect(await limits.tierOf(m)).toBe('trusted');
  });
});

describe('one proposal, one change', () => {
  it('one open proposal per member; a rejected one and an expired one free the member', async () => {
    const m = await member();
    const p = await tiers.propose(m, 'standard', 'why', alice, NOW);
    await expect(tiers.propose(m, 'standard', 'why', carla, later(1000))).rejects.toMatchObject(conflict);
    await expect(tiers.propose(m, 'trusted', 'why', alice, later(1000))).rejects.toMatchObject(conflict);
    await tiers.reject(p.id, 'no', bruno, later(2000));
    const q = await tiers.propose(m, 'standard', 'again', alice, later(3000));
    await expect(tiers.approve(q.id, bruno, later(3000 + 7 * DAY))).rejects.toMatchObject(conflict);
    const r = await tiers.propose(m, 'standard', 'third', alice, later(3000 + 7 * DAY));
    expect(await tiers.approve(r.id, bruno, later(4000 + 7 * DAY))).toMatchObject({ status: 'approved' });
  });

  it('a rejection by the proposer is refused; a repeated approval or rejection is refused and writes nothing', async () => {
    const m = await member();
    const p = await tiers.propose(m, 'standard', 'why', alice, NOW);
    await expect(tiers.reject(p.id, 'changed my mind', alice, later(1000))).rejects.toMatchObject(forbidden);
    await tiers.approve(p.id, bruno, later(2000));
    const before = await written(m);
    await expect(tiers.approve(p.id, bruno, later(3000))).rejects.toMatchObject(conflict);
    await expect(tiers.approve(p.id, carla, later(3000))).rejects.toMatchObject(conflict);
    await expect(tiers.reject(p.id, 'late', carla, later(3000))).rejects.toMatchObject(conflict);
    expect(await written(m)).toEqual(before);
  });

  it('a tier that changed since the proposal refuses the approval', async () => {
    const m = await member();
    const p = await tiers.propose(m, 'standard', 'why', alice, NOW);
    await limits.setTier(m, 'trusted', 'system', 'seed', NOW);
    const before = await written(m);
    await expect(tiers.approve(p.id, bruno, later(1000))).rejects.toMatchObject(conflict);
    expect(await written(m)).toEqual(before);
  });

  it.each([
    ['suspended', `update identity.staff_account set status = 'suspended' where id = $1`],
    ['moved out of compliance', `update identity.staff_role set revoked_at = now(), revoked_by = staff_id where staff_id = $1`],
  ])('a proposal of a person since %s is not approved; another compliance person may turn it down', async (_name, sql) => {
    const left = { partyId: uuidv7(), role: 'compliance' };
    await staff(left.partyId);
    const m = await member();
    const p = await tiers.propose(m, 'standard', 'why', left, NOW);
    await db.query(sql, [left.partyId]);
    const before = await written(m);
    await expect(tiers.approve(p.id, bruno, later(1000))).rejects.toMatchObject(conflict);
    expect(await written(m)).toEqual(before);
    expect((await tiers.reject(p.id, 'propose it again', bruno, later(2000))).status).toBe('rejected');
  });

  it('an audit write that fails leaves no proposal, and an approval or a rejection as if never made', async () => {
    // The entry is written, then the call fails: the row goes with the transaction.
    class Failing extends AuditService {
      override async record(input: AuditInput, now: Date, on?: Parameters<AuditService['record']>[2]): ReturnType<AuditService['record']> {
        await super.record(input, now, on);
        throw new Error('audit down');
      }
    }
    const failing = service({ audit: new Failing(db) });
    const m = await member();
    await expect(failing.propose(m, 'standard', 'why', alice, NOW)).rejects.toThrow('audit down');
    expect(await written(m)).toEqual({ tier: [], requests: [], decisions: [], entries: [] });
    const p = await tiers.propose(m, 'standard', 'why', alice, NOW);
    const before = await written(m);
    await expect(failing.approve(p.id, bruno, later(1000))).rejects.toThrow('audit down');
    await expect(failing.reject(p.id, 'no', bruno, later(1000))).rejects.toThrow('audit down');
    expect(await written(m)).toEqual(before);
  });

  it('with the flag off every call answers FEATURE_OFF and writes nothing', async () => {
    const off = service({ flags: new StaticFlags() });
    const m = await member();
    const p = await tiers.propose(m, 'standard', 'why', alice, NOW);
    const before = await written(m);
    const calls = [() => off.propose(m, 'standard', 'why', alice, NOW), () => off.approve(p.id, bruno, NOW), () => off.reject(p.id, 'no', bruno, NOW), () => off.view(m, NOW), () => off.list(NOW)];
    for (const call of calls) await expect(call()).rejects.toMatchObject({ code: 'FEATURE_OFF' });
    expect(await written(m)).toEqual(before);
  });
});

describe('one compliance person outside production (T-2322)', () => {
  const tiersIn = (appEnv: string | undefined) => new RiskTierChange({ db, flags: new StaticFlags(undefined, { [RISK_TIER_FLAG]: true }), approvals: new ApprovalService(db, undefined, appEnv), audit, limits });

  it('staging: the proposer approves their own change and the audit says so; their own rejection is refused as before', async () => {
    const m = await member({ kyc: 'T1' });
    const own = tiersIn('staging');
    const p = await own.propose(m, 'standard', 'T-2322', alice, NOW);
    await expect(own.reject(p.id, 'no', alice, NOW)).rejects.toMatchObject(forbidden);
    expect(await limits.tierOf(m)).toBe('new');
    expect((await own.approve(p.id, alice, NOW)).status).toBe('approved');
    expect(await limits.tierOf(m)).toBe('standard');
    expect((await audit.list(m)).find((e) => e.action === 'risk_tier.approved')!.payload).toEqual({ from: 'new', to: 'standard', requestId: p.id, proposedBy: alice.partyId, approvedOwnProposal: true });
  });

  it.each(['prod', 'development', undefined])('%s: refused', async (appEnv) => {
    const m = await member({ kyc: 'T1' });
    const two = tiersIn(appEnv);
    const p = await two.propose(m, 'standard', 'T-2322', alice, NOW);
    await expect(two.approve(p.id, alice, NOW)).rejects.toMatchObject(forbidden);
    expect(await limits.tierOf(m)).toBe('new');
  });
});
