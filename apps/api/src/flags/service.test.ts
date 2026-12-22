// TST-ADM-002: flipping a money flag or provider binding needs two distinct admins. Given one
// approval, the flag is unchanged.
import fs from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { ApprovalService } from '../approvals/service.ts';
import { AuditService } from '../audit/service.ts';
import { createApp } from '../app.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { simulatorFlagViolations } from '../config.ts';
import { loadRegistry } from '../billing/capabilities.ts';
import { createRegistry } from '../registry.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { assertProdSimulatorsSafe, FlagService, isMoneyFlag, MONEY_FLAG } from './service.ts';

let db: TestDatabase;
let flags: FlagService;
let audit: AuditService;
const admin1 = { partyId: uuidv7(), role: 'admin' };
const admin2 = { partyId: uuidv7(), role: 'admin' };
const now = new Date('2026-11-01T10:00:00Z');

beforeAll(async () => {
  db = await createTestDatabase();
  audit = new AuditService(db);
  flags = new FlagService(db, new ApprovalService(db), audit);
}, 60_000);
afterAll(async () => db.close());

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
    const guarded = new FlagService(db, new ApprovalService(db), audit, (key) => (key === 'fx.enabled' ? 'Flag fx.enabled cannot go on: port fx is still a simulator' : undefined));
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
    const guarded = new FlagService(db, new ApprovalService(db), audit, (key) => {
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
    const app = createApp({ db, registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => now, refuseFlagsOnSimulators: true, appEnv: 'prod' });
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
    createApp({ db, registry: r, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => now, refuseFlagsOnSimulators: true, appEnv: 'prod' }).services.flags as FlagService;

  it('refuses the flip at the proposal and again at the approval while the port is a simulator, then completes the two-person flow with another mode bound', async () => {
    expect(registry.bindingFor('events', 'IL')?.mode).toBe('sim');
    const onSim = await prodFlags(registry);
    const onBound = await prodFlags(bound);
    await expect(onSim.propose(FLAG, true, admin1, 'go', now)).rejects.toMatchObject(REFUSED);
    expect((await db.query(`select 1 from ops.approval_request where kind = 'flag_flip' and subject like 'webhooks.outbound:%'`)).rows).toHaveLength(0);

    const req = await onBound.propose(FLAG, true, admin1, 'go', now);
    expect(req.status).toBe('awaiting_second_approval');
    await expect(onSim.approve(req.id, admin2, now)).rejects.toMatchObject(REFUSED);
    expect(await onSim.isOn(FLAG)).toBe(false);

    // The next day's proposal is a fresh request.
    const later = new Date('2026-11-02T10:00:00Z');
    const again = await onBound.propose(FLAG, true, admin1, 'go', later);
    expect(again.status).toBe('awaiting_second_approval');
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
