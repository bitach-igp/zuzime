// TST-ADM-002: flipping a money flag or provider binding needs two distinct admins. Given one
// approval, the flag is unchanged.
import fs from 'node:fs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SimulatorHost } from '@zuz/simulators';
import { gatesFor, MONEY_FLAG as DOMAIN_MONEY_FLAG, uuidv7 } from '@zuz/domain';
import { ApprovalService } from '../approvals/service.ts';
import { AuditService } from '../audit/service.ts';
import { createApp } from '../app.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { simulatorFlagViolations } from '../config.ts';
import { loadRegistry } from '../billing/capabilities.ts';
import { createRegistry } from '../registry.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { assertProdSimulatorsSafe, FlagService, isMoneyFlag, MONEY_FLAG } from './service.ts';
import { approvalsAsGiven } from '../test-approvals.ts';
import { testPii } from '../test-accounts.ts';

let db: TestDatabase;
let flags: FlagService;
let audit: AuditService;
const admin1 = { partyId: uuidv7(), role: 'admin' };
const admin2 = { partyId: uuidv7(), role: 'admin' };
const now = new Date('2026-11-01T10:00:00Z');

beforeAll(async () => {
  db = await createTestDatabase();
  audit = new AuditService(db);
  flags = new FlagService(db, new ApprovalService(db), audit, 'test');
}, 60_000);
afterAll(async () => db.close());

/** An admin with a staff account, as a sign-off names its person. */
async function staff(name: string) {
  const id = uuidv7();
  await db.query(`insert into identity.staff_account (id, display_name, email_sealed, email_index, status, created_via, created_at, status_changed_at) values ($1, $2, '\\x00', $3, 'active', 'founding', $4, $4)`, [id, name, Buffer.from(id), now]);
  return { partyId: id, role: 'admin' };
}
let signed = 0;
const sign = (key: string, gate: string, by: { partyId: string; role: string }, when: Date, outcome = 'met') => flags.signGate(key, { gate, outcome, note: 'CI run 4711' }, by, `key-gate-${++signed}`, when);
const gateIds = (key: string) => gatesFor(key).map((g) => g.id);
async function signAll(key: string, by: { partyId: string; role: string }, when: Date, but: readonly string[] = []): Promise<void> {
  for (const gate of gateIds(key)) if (!but.includes(gate)) await sign(key, gate, by, when);
}

describe('FlagService (REQ-ADM-002)', () => {
  it('reads registry defaults and treats unknown flags as off', async () => {
    expect(await flags.isOn('auth.passkey.primary')).toBe(true);
    expect(await flags.isOn('wallet.enabled')).toBe(false);
    expect(await flags.isOn('made.up')).toBe(false);
    expect(isMoneyFlag('wallet.enabled')).toBe(true);
    expect(isMoneyFlag('ui.hebrew')).toBe(false);
    expect((await flags.list()).find((f) => f.key === 'wallet.enabled')).toMatchObject({ value: false, default: false, owner: 'Ezra', money: true });
  });

  it('wallet.subAccounts (T-0751) is off by default, is a money flag, and has an owner', async () => {
    expect(await flags.isOn('wallet.subAccounts')).toBe(false);
    expect(isMoneyFlag('wallet.subAccounts')).toBe(true);
    const row = (await flags.list()).find((f) => f.key === 'wallet.subAccounts');
    expect(row).toMatchObject({ value: false, default: false, money: true });
    expect(row?.owner).toBeTruthy();
  });

  it('billing.monthlyFee (T-1523) is off by default, owned by Zvi, and the only billing flag that is a money flag', async () => {
    const row = (await flags.list()).find((f) => f.key === 'billing.monthlyFee');
    expect(row).toMatchObject({ value: false, default: false, owner: 'Zvi', money: true });
    expect(await flags.isOn('billing.monthlyFee')).toBe(false);
    expect(isMoneyFlag('billing.monthlyFee')).toBe(true);
    for (const k of ['billing.stripe', 'billing.applePay', 'billing.monthlyFeeX']) expect(isMoneyFlag(k)).toBe(false);
    const admin = fs.readFileSync(new URL('../../../admin/src/providers/money-flags.ts', import.meta.url), 'utf8');
    expect(/MONEY_FLAG = (\/.*\/);/.exec(admin)?.[1]).toBe(MONEY_FLAG.source.replace(/^/, '/').concat('/'));
  });

  it('one admin proposing wallet.enabled leaves it off; a second distinct admin flips it, with an audit entry', async () => {
    const req = await flags.propose('wallet.enabled', true, admin1, 'pilot go-live', now);
    expect(req.status).toBe('awaiting_second_approval');
    expect(await flags.isOn('wallet.enabled')).toBe(false);
    await expect(flags.approve(req.id, admin1, now)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await flags.isOn('wallet.enabled')).toBe(false);
    const done = await flags.approve(req.id, admin2, now);
    expect(done.status).toBe('approved');
    expect(await flags.isOn('wallet.enabled')).toBe(true);
    const entries = await audit.list('wallet.enabled');
    expect(entries[0]).toMatchObject({ action: 'flag.flip', actorId: admin2.partyId, reason: 'pilot go-live' });
    expect(await audit.verify()).toMatchObject({ ok: true });
    const state = await db.query<{ approval_id: string; audit_id: string }>(`select approval_id, audit_id from ops.flag_state where key = 'wallet.enabled'`);
    expect(state.rows[0]).toEqual({ approval_id: req.id, audit_id: entries[0]!.id });
  });

  it('non-admins cannot propose, unknown flags are refused, and a no-op flip is refused', async () => {
    await expect(flags.propose('ui.hebrew', false, { partyId: uuidv7(), role: 'finance' }, 'x', now)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(flags.propose('not.a.flag', true, admin1, 'x', now)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(flags.propose('wallet.enabled', true, admin1, 'again', now)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });

  it('flag state cannot be written directly without an approval and an audit entry (FK)', async () => {
    await expect(db.query(`insert into ops.flag_state (key, value, changed_at, approval_id, audit_id) values ('p2p.enabled', true, now(), $1, $2)`, [uuidv7(), uuidv7()])).rejects.toMatchObject({ code: '23503' });
  });
});

describe('FlagService.approve decides only a flag flip (T-1502, TST-ADM-002 a)', () => {
  it('a credit_limit request id answers NOT_FOUND, records no decision, flips nothing and leaves the request open', async () => {
    const credit = await new ApprovalService(db).request({ kind: 'credit_limit', subject: 't1502:flags-credit', scope: 'platform', requestedBy: admin1, payload: { key: 'wallet.enabled', to: true, reason: 'not a flip' } }, now);
    const stateBefore = (await db.query('select key, value, approval_id from ops.flag_state order by key')).rows;
    await expect(flags.approve(credit.id, admin2, now)).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Approval request not found' });
    await expect(flags.approve(uuidv7(), admin2, now)).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Approval request not found' });
    expect((await db.query('select 1 from ops.approval_decision where request_id = $1', [credit.id])).rows).toHaveLength(0);
    expect((await new ApprovalService(db).get(credit.id))!.status).toBe('awaiting_second_approval');
    expect((await db.query('select key, value, approval_id from ops.flag_state order by key')).rows).toEqual(stateBefore);
  });
});

describe('a flag on a simulator port (T-0043)', () => {
  it('cannot be turned on while the guard names a simulator, and can when it does not', async () => {
    const guarded = new FlagService(db, new ApprovalService(db), audit, 'test', (key) => (key === 'fx.enabled' ? 'Flag fx.enabled cannot go on: port fx is still a simulator' : undefined));
    await expect(guarded.propose('fx.enabled', true, admin1, 'go', now)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(await guarded.isOn('fx.enabled')).toBe(false);
    const req = await guarded.propose('p2p.enabled', true, admin1, 'go', now);
    expect(req.status).toBe('awaiting_second_approval');
  });
});

// T-0736: membership billing is waived, so the three Stripe flags default off and a production boot with the billing port on its simulator passes the T-0043 guard.
describe('the billing flags default off (T-0736)', () => {
  const BILLING = ['billing.stripe', 'billing.applePay', 'billing.googlePay'];
  const { registry } = createRegistry('sim');

  it('the registry defaults leave no simulator port with a flag on, so a prod boot passes the guard (and a future default-on edit fails here)', async () => {
    for (const key of BILLING) expect(await flags.isOn(key)).toBe(false);
    expect(registry.bindingFor('billing', 'IL')?.mode).toBe('sim');
    // The registry defaults alone (earlier tests in this file turned other flags on in the store).
    const defaults = new Map(loadRegistry().map((r) => [r.key, r.defaultProd]));
    const atDefaults = { isOn: async (key: string) => defaults.get(key) ?? false, keys: () => [...defaults.keys()] };
    // T-1176: the flags pass, but the auth simulator, which has no flag, is refused in prod and only there.
    await expect(assertProdSimulatorsSafe('prod', registry, 'IL', atDefaults)).rejects.toThrow(/^Production refuses to start: port auth \(IL\) is a simulator/);
    await expect(assertProdSimulatorsSafe('prod', registry, 'US', atDefaults)).rejects.toThrow(/port auth \(US\) is a simulator/);
    for (const appEnv of ['staging', 'development', 'test']) await expect(assertProdSimulatorsSafe(appEnv, registry, 'IL', atDefaults)).resolves.toBeUndefined();
    // With auth bound to something that is not a simulator, the defaults pass.
    const realAuth = { bindingFor: (cap: string, m: 'US' | 'IL') => (cap === 'auth' ? { ...registry.bindingFor(cap, m)!, mode: 'sandbox' as const } : registry.bindingFor(cap, m)) } as unknown as typeof registry;
    await expect(assertProdSimulatorsSafe('prod', realAuth, 'IL', atDefaults)).resolves.toBeUndefined();
    // With one billing flag on, the same guard names it.
    await expect(assertProdSimulatorsSafe('prod', registry, 'IL', { ...atDefaults, isOn: async (key) => key === 'billing.stripe' || (defaults.get(key) ?? false) })).rejects.toThrow(/port billing is a simulator but flag billing\.stripe is on/);
  });

  // T-1213: the hybrid auth port (WebAuthn passkey leg, simulated OTP leg) is still a simulator to this guard, in both markets, and only in prod.
  it('production refuses to boot on the auth port while its OTP leg is the simulator, even with the WebAuthn passkey leg bound', async () => {
    const defaults = new Map(loadRegistry().map((r) => [r.key, r.defaultProd]));
    const atDefaults = { isOn: async (key: string) => defaults.get(key) ?? false, keys: () => [...defaults.keys()] };
    const { registry: hybrid, providers } = createRegistry('sim', undefined, { appEnv: 'prod', authPasskey: { provider: 'webauthn', rpId: 'zuzime.com', origins: ['https://zuzime.com'] } });
    expect(providers['auth-passkey']).toBe('webauthn');
    for (const market of ['IL', 'US'] as const) {
      expect(hybrid.bindingFor('auth', market)?.mode).toBe('sim');
      await expect(assertProdSimulatorsSafe('prod', hybrid, market, atDefaults)).rejects.toThrow(new RegExp(`^Production refuses to start: port auth \\(${market}\\) is a simulator \\(or its OTP leg is simulated\\)`));
    }
    for (const appEnv of ['staging', 'development', 'test']) await expect(assertProdSimulatorsSafe(appEnv, hybrid, 'IL', atDefaults)).resolves.toBeUndefined();
  });

  it('turning a billing flag on while billing is on the simulator is refused in production, and the flag stays off', async () => {
    const guarded = new FlagService(db, new ApprovalService(db), audit, 'test', (key) => {
      const hit = simulatorFlagViolations((port) => registry.bindingFor(port, 'IL')?.mode, (flag) => flag === key)[0];
      return hit ? `Flag ${key} cannot go on: port ${hit.port} is still a simulator` : undefined;
    });
    for (const key of BILLING) {
      await expect(guarded.propose(key, true, admin1, 'go', now)).rejects.toMatchObject({ code: 'VALIDATION_FAILED', message: expect.stringContaining('port billing is still a simulator') });
      expect(await guarded.isOn(key)).toBe(false);
    }
  });
});

// T-1520: the recon-only flag reads the institution-banking port, so the production flip guard (app.ts simulatorFlipGuard) refuses it while that port is a simulator.
describe('R8b: institutions.usBankingRecon on a simulator port (T-1520)', () => {
  it('is refused through the app\'s own flip guard with no approval request written; proposing it off is not refused by the guard', async () => {
    const { registry } = createRegistry('sim');
    expect(registry.bindingFor('institution-banking', 'IL')?.mode).toBe('sim');
    const app = approvalsAsGiven(createApp({ db, registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => now, refuseFlagsOnSimulators: true, appEnv: 'prod', pii: testPii }));
    const guarded = app.services.flags;
    expect(guarded).toBeInstanceOf(FlagService); // no `flags` injected: the app builds its own, with the production flip guard
    const flagService = guarded as FlagService;
    const requests = async () => (await db.query(`select 1 from ops.approval_request where kind = 'flag_flip' and subject like 'institutions.usBankingRecon:%'`)).rows.length;
    await expect(flagService.propose('institutions.usBankingRecon', true, admin1, 'go', now)).rejects.toMatchObject({ code: 'VALIDATION_FAILED', message: 'Flag institutions.usBankingRecon cannot go on: port institution-banking is still a simulator' });
    expect(await requests()).toBe(0);
    expect(await flagService.isOn('institutions.usBankingRecon')).toBe(false);
    // Off is never the guard's business: the flag is already off, so the answer is the no-op refusal, not the simulator one.
    await expect(flagService.propose('institutions.usBankingRecon', false, admin1, 'stop', now)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', message: 'Flag institutions.usBankingRecon is already false' });
    expect(await requests()).toBe(0);
  });
});

// T-1820: webhooks.outbound goes on in production only once the events port is bound to something other than its simulator.
describe('webhooks.outbound on the events port (T-1820)', () => {
  const FLAG = 'webhooks.outbound';
  const REFUSED = { code: 'VALIDATION_FAILED', message: 'Flag webhooks.outbound cannot go on: port events is still a simulator' };
  const { registry } = createRegistry('sim');
  // The same registry with the events port answering another mode.
  const bound = Object.create(registry, {
    bindingFor: { value: (cap: string, m: 'US' | 'IL') => (cap === 'events' ? { ...registry.bindingFor(cap, m)!, mode: 'sandbox' } : registry.bindingFor(cap, m)) },
  }) as typeof registry;
  /** The flag service a production app builds, with the app's own flip guard. */
  const prodFlags = async (r: typeof registry) =>
    approvalsAsGiven(createApp({ db, registry: r, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => now, refuseFlagsOnSimulators: true, appEnv: 'prod', pii: testPii })).services.flags as FlagService;

  it('refuses the flip at the proposal and again at the approval while the port is a simulator, then completes the two-person flow with another mode bound', async () => {
    expect(registry.bindingFor('events', 'IL')?.mode).toBe('sim');
    const onSim = await prodFlags(registry);
    const onBound = await prodFlags(bound);
    await expect(onSim.propose(FLAG, true, admin1, 'go', now)).rejects.toMatchObject(REFUSED);
    expect((await db.query(`select 1 from ops.approval_request where kind = 'flag_flip' and subject like 'webhooks.outbound:%'`)).rows).toHaveLength(0);

    await signAll(FLAG, await staff('Ada'), now); // a production app holds the checklist (T-2295)
    const req = await onBound.propose(FLAG, true, admin1, 'go', now);
    expect(req.status).toBe('awaiting_second_approval');
    await expect(onSim.approve(req.id, admin2, now)).rejects.toMatchObject(REFUSED);
    expect(await onSim.isOn(FLAG)).toBe(false);

    // The next day's proposal finds the waiting request.
    const later = new Date('2026-11-02T10:00:00Z');
    const again = await onBound.propose(FLAG, true, admin1, 'go', later);
    expect(again).toMatchObject({ id: req.id, status: 'awaiting_second_approval' });
    expect(await onBound.isOn(FLAG)).toBe(false);
    expect((await onBound.approve(again.id, admin2, later)).status).toBe('approved');
    expect(await onBound.isOn(FLAG)).toBe(true);
  });

  it('refuses a production boot with the flag on in the store or in the registry default, naming the events port and the flag', async () => {
    const message = /^Production refuses to start: .*port events is a simulator but flag webhooks\.outbound is on/;
    // The flag store holds the flip made above.
    await expect(assertProdSimulatorsSafe('prod', registry, 'IL', flags)).rejects.toThrow(message);
    const defaultOn = { isOn: async (key: string) => key === FLAG, keys: () => [FLAG] };
    for (const market of ['IL', 'US'] as const) await expect(assertProdSimulatorsSafe('prod', registry, market, defaultOn)).rejects.toThrow(message);
    for (const appEnv of ['staging', 'development', 'test']) await expect(assertProdSimulatorsSafe(appEnv, registry, 'IL', defaultOn)).resolves.toBeUndefined();
  });
});

describe('a flag change is written whole (T-1990)', () => {
  const T0 = new Date('2026-11-03T10:00:00Z');
  const at = (hours: number): Date => new Date(T0.getTime() + hours * 3_600_000);
  const admin = () => ({ partyId: uuidv7(), role: 'admin' });
  const approvals = () => new ApprovalService(db);
  async function failing(table: string, work: () => Promise<void>): Promise<void> {
    await db.query(`create or replace function public.t1940_fail() returns trigger language plpgsql as $$ begin raise exception 't1940 injected'; end $$`);
    await db.query(`create trigger t1940_fail before insert on ${table} for each row execute function public.t1940_fail()`);
    try {
      await work();
    } finally {
      await db.query(`drop trigger t1940_fail on ${table}`);
    }
  }
  const decisions = async (id: string) => (await db.query('select 1 from ops.approval_decision where request_id = $1', [id])).rows.length;
  const state = async (key: string, id: string) => ({
    on: await flags.isOn(key),
    request: (await approvals().get(id))!.status,
    decisions: await decisions(id),
    audit: (await db.query(`select 1 from audit.entry where action = 'flag.flip' and payload->>'approvalId' = $1`, [id])).rows.length,
  });
  const open = { request: 'awaiting_second_approval', decisions: 1, audit: 0 };
  const done = { request: 'approved', decisions: 2, audit: 1 };
  /** Two admins change the flag. */
  const change = async (key: string, value: boolean, when: Date) => flags.approve((await flags.propose(key, value, admin(), 'T-1990', when)).id, admin(), when);

  describe('the approval and its effect are one (T-1990)', () => {
    it.each([['esim.holafly', 'audit.entry', true], ['insurance.coverGenius', 'ops.flag_state', true], ['esim.holafly', 'ops.flag_state', false], ['ui.hebrew', 'audit.entry', false]] as const)('%s: a failing write of %s leaves the request open and the flag as it was; the same admin then switches it to %s once', async (key, table, to) => {
      const req = await flags.propose(key, to, admin(), 'T-1990', T0);
      const by = admin();
      await failing(table, async () => expect(flags.approve(req.id, by, T0)).rejects.toThrow('t1940 injected'));
      expect(await state(key, req.id)).toEqual({ on: !to, ...open });
      expect((await flags.approve(req.id, by, T0)).status).toBe('approved');
      expect(await state(key, req.id)).toEqual({ on: to, ...done });
      for (const who of [by, admin()]) await expect(flags.approve(req.id, who, T0)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', message: 'Request already approved' });
      expect(await state(key, req.id)).toEqual({ on: to, ...done });
    });

    it.each([['concierge.partner', true], ['auth.passkey.primary', false]] as const)('%s: a request made from an earlier state is refused and stays undecided (switch to %s)', async (key, to) => {
      const first = await flags.propose(key, to, admin(), 'day one', T0);
      // A second open request from the same state: its subject names another day, and it is written past the service.
      const second = await approvals().request({ kind: 'flag_flip', subject: first.subject.replace(/2026-11-03$/, '2026-11-04'), scope: 'platform', requestedBy: admin(), payload: first.payload }, at(24));
      expect(second.id).not.toBe(first.id);
      for (const who of [admin(), admin()]) await flags.approve(second.id, who, at(24));
      // The flag already reads what the first request asks for; then it is changed back, so only its last change tells the two apart.
      await expect(flags.approve(first.id, admin(), at(25))).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      expect(await state(key, first.id)).toEqual({ on: to, ...open });
      await change(key, !to, at(26));
      await expect(flags.approve(first.id, admin(), at(27))).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      expect(await state(key, first.id)).toEqual({ on: !to, ...open });
      // A request made from the state in force applies.
      await change(key, to, at(28));
      expect(await flags.isOn(key)).toBe(to);
    });

    it('a request that crossed midnight, with the flag unchanged since, applies', async () => {
      const req = await flags.propose('il.payinit', true, admin(), 'late', new Date('2026-11-03T23:59:00Z'));
      await flags.approve(req.id, admin(), new Date('2026-11-04T00:01:00Z'));
      expect(await state('il.payinit', req.id)).toEqual({ on: true, ...done });
    });

    it('a request that names another value than the one in force is refused and stays undecided', async () => {
      const req = await flags.propose('us.openbanking1033', true, admin(), 'T-1990', T0);
      await db.query(`update ops.approval_request set payload = jsonb_set(payload, '{from}', 'true') where id = $1`, [req.id]);
      await expect(flags.approve(req.id, admin(), T0)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      expect(await state('us.openbanking1033', req.id)).toEqual({ on: false, ...open });
    });

    it('a switch-off with an incident shows its words once, and only when it is in force', async () => {
      const key = 'bit.interop';
      await change(key, true, T0);
      const words = { title: 'Transfers are paused', body: 'We are looking into it.' };
      const req = await flags.propose(key, false, admin(), 'incident', at(1), words);
      const by = admin();
      const shown = async () => (await flags.incidents()).filter((i) => i.key === key);
      await failing('ops.flag_state', async () => expect(flags.approve(req.id, by, at(1))).rejects.toThrow('t1940 injected'));
      expect(await shown()).toEqual([]);
      await flags.approve(req.id, by, at(1));
      expect(await shown()).toEqual([{ key, ...words, since: at(1).toISOString() }]);
    });

    it('a simulator port at the approval refuses the switch-on, undecided, and never a switch-off', async () => {
      const guarded = new FlagService(db, approvals(), audit, 'test', (key) => `Flag ${key} cannot go on: its port is still a simulator`);
      const on = await flags.propose('kyc.mdl', true, admin(), 'T-1990', T0);
      await expect(guarded.approve(on.id, admin(), T0)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
      expect(await state('kyc.mdl', on.id)).toEqual({ on: false, ...open });
      await flags.approve(on.id, admin(), T0);
      const off = await guarded.propose('kyc.mdl', false, admin(), 'T-1990', at(1));
      await guarded.approve(off.id, admin(), at(1));
      expect(await state('kyc.mdl', off.id)).toEqual({ on: false, ...done });
    });

    it('a request past its time is refused and reads as expired; another kind of request is not touched', async () => {
      const req = await flags.propose('growth.referral', true, admin(), 'T-1990', T0);
      await expect(flags.approve(req.id, admin(), at(8 * 24))).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', message: 'Request expired' });
      expect(await state('growth.referral', req.id)).toEqual({ on: false, ...open, request: 'expired' });
      const other = await approvals().request({ kind: 'credit_limit', subject: 't1940:flags-credit', scope: 'platform', requestedBy: admin(), payload: {} }, T0);
      await expect(flags.approve(other.id, admin(), at(8 * 24))).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Approval request not found' });
      expect((await approvals().get(other.id))!.status).toBe('awaiting_second_approval');
    });

    it('an approval that does not complete the request changes nothing; one that completes it from the proposal applies it', async () => {
      const key = 'funding.rtp';
      const service = approvals();
      const own = new FlagService(db, service, audit, 'test');
      const { id } = await service.request({ kind: 'flag_flip', subject: `${key}:true:default:2026-11-03`, scope: 'platform', requestedBy: admin(), payload: { key, from: false, to: true, reason: 'T-1990' } }, T0);
      expect((await own.approve(id, admin(), T0)).status).toBe('awaiting_second_approval');
      expect(await state(key, id)).toEqual({ on: false, ...open });
      // The proposer read the request before the other decision was recorded.
      const read = service.get.bind(service);
      vi.spyOn(service, 'get').mockImplementationOnce(async (requestId, client) => ({ ...(await read(requestId, client))!, approvals: 0 }));
      expect((await own.propose(key, true, admin(), 'again', T0)).status).toBe('approved');
      expect(await state(key, id)).toEqual({ on: true, ...done });
    });
  });

  describe('a proposal is written whole (T-1990)', () => {
    it.each([['ops.approval_request', 'auth.orgSso'], ['ops.approval_decision', 'notify.whatsapp']] as const)('a failing write of %s leaves no request and no decision, and the same call then succeeds', async (table, key) => {
      const by = admin();
      const when = T0;
      const left = async () => (await db.query(`select 1 from ops.approval_request where subject like $1`, [`${key}:true:default:${when.toISOString().slice(0, 10)}`])).rows.length;
      await failing(table, async () => expect(flags.propose(key, true, by, 'T-1990', when)).rejects.toThrow('t1940 injected'));
      expect(await left()).toBe(0);
      const req = await flags.propose(key, true, by, 'T-1990', when);
      expect(req).toMatchObject({ status: 'awaiting_second_approval', approvals: 1 });
      // A repeat answers the same request, with no second decision; so does another admin's proposal of the same change.
      for (const who of [by, admin()]) expect(await flags.propose(key, true, who, 'T-1990', when)).toMatchObject({ id: req.id, approvals: 1 });
      expect([await left(), await decisions(req.id)]).toEqual([1, 1]);
    });
  });
});

describe('a waiting flag change (T-2182, TST-ADM-002)', () => {
  const T0 = new Date('2026-11-05T23:59:00Z');
  const AFTER_MIDNIGHT = new Date('2026-11-06T00:01:00Z');
  const days = (n: number): Date => new Date(T0.getTime() + n * 86_400_000);
  const admin = () => ({ partyId: uuidv7(), role: 'admin' });
  const approvals = () => new ApprovalService(db);
  const requestsFor = async (key: string) => (await db.query(`select 1 from ops.approval_request where kind = 'flag_flip' and subject like $1`, [`${key}:%`])).rows.length;

  it('proposed at 23:59 it is listed after midnight, a second proposal finds it, and a second admin approves it', async () => {
    const key = 'p2p.scanCode';
    const proposer = admin();
    const req = await flags.propose(key, true, proposer, 'late', T0);
    expect(await flags.pendingFlip(key, true, AFTER_MIDNIGHT)).toMatchObject({ id: req.id, status: 'awaiting_second_approval' });
    for (const who of [proposer, admin()]) expect(await flags.propose(key, true, who, 'again', AFTER_MIDNIGHT)).toMatchObject({ id: req.id, approvals: 1 });
    expect(await requestsFor(key)).toBe(1);
    expect(await flags.isOn(key)).toBe(false);
    expect((await flags.approve(req.id, admin(), AFTER_MIDNIGHT)).status).toBe('approved');
    expect(await flags.isOn(key)).toBe(true);
  });

  it('is listed on every day until it expires, and the next proposal after that is a new request', async () => {
    const key = 'p2p.contactPick';
    const req = await flags.propose(key, true, admin(), 'waiting', T0);
    for (const n of [1, 3, 6]) expect((await flags.pendingFlip(key, true, days(n)))?.id, `day ${n}`).toBe(req.id);
    expect((await flags.pendingFlip(key, true, new Date(Date.parse(req.expiresAt) - 1)))?.id).toBe(req.id);
    expect(await flags.pendingFlip(key, true, new Date(req.expiresAt))).toBeUndefined();
    const next = await flags.propose(key, true, admin(), 'once more', days(8));
    expect(next.id).not.toBe(req.id);
    expect(next).toMatchObject({ status: 'awaiting_second_approval', approvals: 1 });
    expect((await flags.pendingFlip(key, true, days(8)))?.id).toBe(next.id);
  });

  it('a rejected request is not found again', async () => {
    const key = 'card.agentic';
    const req = await flags.propose(key, true, admin(), 'no', T0);
    await approvals().decide(req.id, admin(), 'reject', T0, { expectedKind: 'flag_flip' });
    expect(await flags.pendingFlip(key, true, AFTER_MIDNIGHT)).toBeUndefined();
    const next = await flags.propose(key, true, admin(), 'yes', AFTER_MIDNIGHT);
    expect(next.id).not.toBe(req.id);
    expect(next.status).toBe('awaiting_second_approval');
  });

  it('an approved change is not found again, and on, off and on in one day needs two people each time', async () => {
    const key = 'wallet.pass';
    const seen: string[] = [];
    for (const [hour, to] of [[1, true], [2, false], [3, true]] as const) {
      const when = new Date(`2026-11-06T0${hour}:00:00Z`);
      const req = await flags.propose(key, to, admin(), 'toggle', when);
      expect(seen).not.toContain(req.id);
      seen.push(req.id);
      expect(req).toMatchObject({ status: 'awaiting_second_approval', approvals: 1 });
      expect(await flags.isOn(key)).toBe(!to);
      await flags.approve(req.id, admin(), when);
      expect(await flags.isOn(key)).toBe(to);
      for (const value of [true, false]) expect(await flags.pendingFlip(key, value, when)).toBeUndefined();
    }
    expect(await requestsFor(key)).toBe(3);
  });
});

describe('the sign-offs of a switch-on checklist (T-2294, TST-ADM-002)', () => {
  const at = new Date('2026-11-07T10:00:00Z');
  const FLAG = 'monitoring.rules';
  const MET = { gate: 'security', outcome: 'met', note: 'CI run 4711' };
  const rows = async () => (await db.query('select * from ops.flag_gate_signoff where flag_key = $1', [FLAG])).rows.length;

  it('reads the list of money flags from @zuz/domain', () => {
    expect(MONEY_FLAG).toBe(DOMAIN_MONEY_FLAG);
  });

  it('is for admins, whoever calls the service', async () => {
    const ada = await staff('Ada');
    await expect(flags.signGate(FLAG, MET, { ...ada, role: 'finance' }, 'key-t2294-0', at)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await rows()).toBe(0);
  });

  it('a sign-off and its audit entry are one transaction: a failed write of either leaves neither, and the key is free again', async () => {
    const ada = await staff('Ada');
    const audited = async () => (await audit.list(FLAG)).length;
    for (const table of ['ops.flag_gate_signoff', 'audit.entry']) {
      await db.query(`create or replace function public.t2294_fail() returns trigger language plpgsql as $$ begin raise exception 't2294 injected'; end $$`);
      await db.query(`create trigger t2294_fail before insert on ${table} for each row execute function public.t2294_fail()`);
      try {
        await expect(flags.signGate(FLAG, MET, ada, 'key-t2294-1', at)).rejects.toThrow(/t2294 injected/);
      } finally {
        await db.query(`drop trigger t2294_fail on ${table}`);
      }
      expect([await rows(), await audited()]).toEqual([0, 0]);
    }
    expect(await flags.signGate(FLAG, MET, ada, 'key-t2294-1', at)).toEqual({ ...MET, by: 'Ada', at: at.toISOString() });
    expect([await rows(), await audited()]).toEqual([1, 1]);
  });

  it('the latest row is the one written last, also when a clock reads earlier', async () => {
    const ada = await staff('Ada');
    await flags.signGate(FLAG, MET, ada, 'key-t2294-2', at);
    await flags.signGate(FLAG, { ...MET, outcome: 'withdrawn' }, ada, 'key-t2294-3', new Date(at.getTime() - 60_000));
    expect((await flags.signoffs()).get(FLAG)).toEqual([{ ...MET, outcome: 'withdrawn', by: 'Ada', at: '2026-11-07T09:59:00.000Z' }]);
  });
});

describe('the switch-on checklist holds a flip (T-2295, TST-ADM-002)', () => {
  const T0 = new Date('2026-11-09T10:00:00Z');
  const at = (hours: number): Date => new Date(T0.getTime() + hours * 3_600_000);
  const service = (env: string | undefined) => new FlagService(db, new ApprovalService(db), audit, env);
  const prod = () => service('prod');
  const missing = (gates: readonly string[]) => ({ code: 'VALIDATION_FAILED', extra: { missingGates: gates } });
  const requests = async (key: string) => (await db.query(`select 1 from ops.approval_request where kind = 'flag_flip' and subject like $1`, [`${key}:%`])).rows.length;
  const written = async (key: string, id: string) => ({
    on: await flags.isOn(key),
    request: (await new ApprovalService(db).get(id))!.status,
    decisions: (await db.query('select 1 from ops.approval_decision where request_id = $1', [id])).rows.length,
    flips: (await db.query(`select 1 from audit.entry where action = 'flag.flip' and payload->>'approvalId' = $1`, [id])).rows.length,
  });
  const OPEN = { on: false, request: 'awaiting_second_approval', decisions: 1, flips: 0 };
  const DONE = { on: true, request: 'approved', decisions: 2, flips: 1 };

  // A flag for each environment: none has a sign-off.
  it.each([['local', 'institutions.deposits'], ['test', 'institutions.bankFeed'], ['preview', 'institutions.selfServe'], ['staging', 'mcp.write.enabled']] as const)('is information alone in %s: two admins switch a flag on with nothing signed', async (env, key) => {
    const own = service(env);
    const req = await own.propose(key, true, admin1, 'T-2295', T0);
    await own.approve(req.id, admin2, T0);
    expect(await written(key, req.id)).toEqual(DONE);
  });

  it.each(['prod', 'production', 'development', 'Staging', 'staging ', 'elsewhere', '', undefined])('holds where the environment reads %j: with nothing signed the proposal and the second approval are refused, each naming every gate', async (env) => {
    const key = 'phase1.requestLink';
    const own = service(env);
    const before = await requests(key);
    await expect(own.propose(key, true, admin1, 'T-2295', T0)).rejects.toMatchObject(missing(gateIds(key)));
    expect(await requests(key)).toBe(before);
    // A request made where the checklist is information.
    const req = await flags.propose(key, true, admin1, 'T-2295', T0);
    await expect(own.approve(req.id, admin2, T0)).rejects.toMatchObject(missing(gateIds(key)));
    expect(await written(key, req.id)).toEqual(OPEN);
  });

  it('names the gates that are left, in the order of the checklist, and opens at the last one; the two who flip may be the two who signed', async () => {
    const key = 'phase1.recipientInvite';
    const [ada, ben] = [await staff('Ada'), await staff('Ben')];
    const all = gateIds(key);
    await signAll('phase1.recipientContext', ada, T0); // another flag's sign-offs are not this one's
    for (const [i, gate] of all.entries()) {
      await expect(prod().propose(key, true, ada, 'T-2295', T0)).rejects.toMatchObject(missing(all.slice(i)));
      await sign(key, gate, i % 2 ? ada : ben, T0);
    }
    const req = await prod().propose(key, true, ada, 'T-2295', T0);
    expect(await written(key, req.id)).toEqual(OPEN);
    await expect(prod().approve(req.id, ada, T0)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    await expect(prod().approve(req.id, { ...ben, role: 'finance' }, T0)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await written(key, req.id)).toEqual(OPEN);
    await prod().approve(req.id, ben, T0);
    expect(await written(key, req.id)).toEqual(DONE);
  });

  it('a money flag asks for its two extra gates', async () => {
    const key = 'wallet.funderLink';
    const ada = await staff('Ada');
    await signAll(key, ada, T0, ['pentest', 'bankDisclosures']);
    await expect(prod().propose(key, true, admin1, 'T-2295', T0)).rejects.toMatchObject(missing(['pentest', 'bankDisclosures']));
    await sign(key, 'pentest', ada, T0);
    await expect(prod().propose(key, true, admin1, 'T-2295', T0)).rejects.toMatchObject(missing(['bankDisclosures']));
    await sign(key, 'bankDisclosures', ada, T0);
    expect(await prod().propose(key, true, admin1, 'T-2295', T0)).toMatchObject({ status: 'awaiting_second_approval' });
  });

  it('`not_applicable` counts for the gates that take it, and for no other, also when such a row is stored', async () => {
    const key = 'phase1.phoneOptOut';
    const ada = await staff('Ada');
    const may = ['analytics', 'staff7', 'pilot14'];
    for (const gate of may) await sign(key, gate, ada, T0, 'not_applicable');
    await signAll(key, ada, T0, [...may, 'runbook']);
    // Written past the service, which refuses it.
    const entry = await audit.record({ actorId: ada.partyId, actorRole: 'admin', action: 'flag.gate', subject: key, reason: 'T-2295' }, T0);
    await db.query(`insert into ops.flag_gate_signoff (id, flag_key, gate_id, outcome, note, signed_by, signed_at, audit_id) values ($1, $2, 'runbook', 'not_applicable', 'x', $3, $4, $5)`, [uuidv7(), key, ada.partyId, T0, entry.id]);
    await expect(prod().propose(key, true, admin1, 'T-2295', T0)).rejects.toMatchObject(missing(['runbook']));
    await sign(key, 'runbook', ada, T0);
    expect(await prod().propose(key, true, admin1, 'T-2295', T0)).toMatchObject({ status: 'awaiting_second_approval' });
  });

  it('a sign-off withdrawn before the second approval stops the flip and leaves the request open; signed again, the same request applies', async () => {
    const key = 'phase1.accountErasure';
    const ada = await staff('Ada');
    await signAll(key, ada, T0);
    const req = await prod().propose(key, true, admin1, 'T-2295', T0);
    await sign(key, 'security', ada, at(1), 'withdrawn');
    await expect(prod().approve(req.id, admin2, at(2))).rejects.toMatchObject(missing(['security']));
    expect(await written(key, req.id)).toEqual(OPEN);
    // A repeat of the proposal asks again too, though its request is waiting.
    await expect(prod().propose(key, true, admin1, 'T-2295', at(2))).rejects.toMatchObject(missing(['security']));
    await sign(key, 'security', ada, at(3));
    await prod().approve(req.id, admin2, at(4));
    expect(await written(key, req.id)).toEqual(DONE);
  });

  it('a flip to off asks for nothing, and the next switch-on needs a checklist of its own', async () => {
    const key = 'phase1.qualification';
    const ada = await staff('Ada');
    await signAll(key, ada, T0);
    const on = await prod().propose(key, true, admin1, 'T-2295', T0);
    await prod().approve(on.id, admin2, T0);
    // Nothing is signed since the flag went on.
    for (const env of ['prod', undefined]) {
      const off = await service(env).propose(key, false, admin1, 'stop', at(1));
      expect(off.status).toBe('awaiting_second_approval');
      if (env === undefined) await service(env).approve(off.id, admin2, at(1));
    }
    expect(await flags.isOn(key)).toBe(false);
    await expect(prod().propose(key, true, admin1, 'again', at(2))).rejects.toMatchObject(missing(gateIds(key)));
  });

  it('a signed checklist does not lift the simulator check', async () => {
    const key = 'phase1.qualificationEvidence';
    await signAll(key, await staff('Ada'), T0);
    const guarded = new FlagService(db, new ApprovalService(db), audit, 'prod', () => 'its port is still a simulator');
    await expect(guarded.propose(key, true, admin1, 'T-2295', T0)).rejects.toMatchObject({ code: 'VALIDATION_FAILED', message: 'its port is still a simulator' });
    const req = await prod().propose(key, true, admin1, 'T-2295', T0);
    await expect(guarded.approve(req.id, admin2, T0)).rejects.toMatchObject({ message: 'its port is still a simulator' });
    expect(await written(key, req.id)).toEqual(OPEN);
  });
});

describe('one admin flips a flag alone outside production (T-2322)', () => {
  // A flag that is on by default: a flip to off waits for no checklist, in any deployment.
  const key = 'auth.passkey.primary';
  const by = { partyId: uuidv7(), role: 'admin' };
  let own: TestDatabase;
  beforeEach(async () => {
    own = await createTestDatabase();
  }, 60_000);
  afterEach(async () => own.close());
  const flagsIn = (appEnv: string | undefined) => new FlagService(own, new ApprovalService(own, undefined, appEnv), new AuditService(own), appEnv);
  const flips = async () => (await own.query<{ payload: Record<string, unknown> }>(`select payload from audit.entry where action = 'flag.flip' order by seq`)).rows.map((r) => r.payload);

  it('staging: the proposal flips nothing, proposing again flips nothing, and the approval flips it once with an entry that says so', async () => {
    const f = flagsIn('staging');
    const r = await f.propose(key, false, by, 'T-2322', now);
    expect((await f.propose(key, false, by, 'T-2322', now)).id).toBe(r.id);
    expect([r.status, await f.isOn(key)]).toEqual(['awaiting_second_approval', true]);
    expect((await f.approve(r.id, by, now)).status).toBe('approved');
    expect([await f.isOn(key), await flips()]).toEqual([false, [{ approvalId: r.id, approvedOwnProposal: true }]]);
    await expect(f.approve(r.id, by, now)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });

  it.each(['prod', 'development', undefined])('%s: refused; a second admin flips it, and the entry does not say the proposer did', async (appEnv) => {
    const f = flagsIn(appEnv);
    const r = await f.propose(key, false, by, 'T-2322', now);
    await expect(f.approve(r.id, by, now)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await f.isOn(key)).toBe(true);
    await f.approve(r.id, { partyId: uuidv7(), role: 'admin' }, now);
    expect([await f.isOn(key), await flips()]).toEqual([false, [{ approvalId: r.id }]]);
  });

  it('an app reads the deployment it states: unstated, its approval service allows nobody\'s own', async () => {
    const opts = { db: own, registry: new SimulatorHost().registry, market: 'IL' as const, signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example' };
    expect(createApp(opts).services.approvals.appEnv).toBeUndefined();
    const stated = createApp({ ...opts, appEnv: 'test' }).services;
    expect([stated.approvals.appEnv, (stated.payoutAccounts as unknown as { appEnv?: string }).appEnv]).toEqual(['test', 'test']);
  });
});
