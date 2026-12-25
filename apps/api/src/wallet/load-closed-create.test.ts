// No new load for a closed member (T-1349, REQ-WAL-005, REQ-WAL-002). TST-WAL-002, TST-WAL-005: once a member has closed through
// POST /v1/me/closure, a funder's POST /v1/loads for them, a hosted load, and an auto-reload left for them are all refused with the
// answer an unfunded member gets (403 FORBIDDEN), before any transfer row exists and before any vendor call. A replay of a load created
// before the closure is not refused at creation (settlement is T-1351's). An active member loads as today.
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { money, Secret, uuidv7 } from '@zuz/domain';
import { FundingAccountSimulator, fixedClock, SIM_OTP_CODE, SimPasskeyDevice, type AdvanceableClock, type FundingPort } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createPiiCipher } from '../crypto/pii.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { LoadService, runLoad } from './loads.ts';

let db: TestDatabase;
let app: App;
let host: SimulatorHost;
const NOW = new Date('2026-11-02T09:00:00Z');
const USD_100 = { minor: '10000', currency: 'USD' };

interface Member {
  partyId: string;
  access: string;
  stepUp: string;
}

async function register(phone: string): Promise<Member> {
  const s = app.services;
  const started = await s.otp.start({ phone, locale: 'en' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `dev-${phone}`, deviceName: 'Dana' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `dev-${phone}`, deviceName: 'Dana', response: await device.register(r1.options!) });
  const access = r2.tokens!.accessToken;
  const principal = await s.tokens.verifyAccess(access);
  const su = await s.stepUp.start(principal);
  const stepUp = (await s.stepUp.complete(principal, await device.authenticate(su.options))).stepUpToken;
  return { partyId: principal.partyId, access, stepUp };
}

const close = (m: Member, key: string) => dispatch(app, { method: 'POST', url: '/v1/me/closure', headers: { authorization: `Bearer ${m.access}`, 'idempotency-key': key, 'x-step-up': m.stepUp }, rawBody: '', now: NOW });
const postLoad = (payer: Member, body: Record<string, unknown>, key: string) =>
  dispatch(app, { method: 'POST', url: '/v1/loads', headers: { authorization: `Bearer ${payer.access}`, 'idempotency-key': key, 'x-step-up': payer.stepUp }, rawBody: JSON.stringify({ amount: USD_100, method: 'apple_pay', paymentMethodId: 'pm_ok', ...body }), now: NOW });
const transfersTouching = async (partyId: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ops.transfer where from_party_id = $1 or to_party_id = $1`, [partyId])).rows[0]!.n;
const usd = async (partyId: string) => (await app.services.accounts.purses(partyId)).find((p) => p.currency === 'USD')!;

/** Status and the whole problem body; only the per-request traceId is set aside. */
const whole = (r: Awaited<ReturnType<typeof postLoad>>) => ({ status: r.status, body: { ...(r.body as Record<string, unknown>), traceId: '-' } });

/** The refusal `parse` gives a payer who does not fund the member: the closed answer must equal it exactly, every key. */
async function unfundedRefusal(payer: Member, key: string) {
  const r = await postLoad(payer, { memberPartyId: uuidv7(NOW) }, key);
  expect(r.status).toBe(403);
  expect(r.body).toMatchObject({ code: 'FORBIDDEN', detail: 'You can load your own purse or one you fund' });
  return r;
}

/** `funder` funds `kid` through an active membership (the closure does not end it). */
async function fund(funder: Member, kid: Member, tag: string): Promise<void> {
  const m = await app.services.memberships.create({ idempotencyKey: `m-${tag}`, memberPartyId: kid.partyId, funderPartyId: funder.partyId, funderEmail: 'f@example.com', planCode: 'club' }, NOW);
  await app.services.memberships.setStatus(m.id, 'active', NOW);
}

const mainPii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost(fixedClock(NOW.toISOString()) as AdvanceableClock);
  app = createApp({ db, registry: host.registry, market: 'US', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'wallet.enabled': true }), pii: mainPii, identity: new PostgresIdentityRepository(db, mainPii) });
  await app.services.plans.ensurePlan('club', 'Zuz');
  await app.services.plans.createVersion({ planCode: 'club', price: money(4_900n, 'USD'), termMonths: 10, entitlements: {}, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
}, 60_000);
afterAll(async () => db.close());

describe('TST-WAL-002, TST-WAL-005: no new load for a closed member', () => {
  // A failing assertion must not leave a spy behind for the next test.
  afterEach(() => {
    vi.restoreAllMocks();
  });
  it('an active member is loaded by their funder as today', async () => {
    const funder = await register('+12125550401');
    const kid = await register('+12125550402');
    await fund(funder, kid, 'active');
    const r = await postLoad(funder, { memberPartyId: kid.partyId }, 'load-active-0001');
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ state: 'settled' });
    expect((await usd(kid.partyId)).available.minor).toBe(10_000n);
  });

  it('a funder\'s POST /loads for a closed member is 403 FORBIDDEN, with no transfer row and no vendor call', async () => {
    const funder = await register('+12125550411');
    const kid = await register('+12125550412');
    await fund(funder, kid, 'closed-1');
    expect((await close(kid, 'closure-kid-0001')).body).toMatchObject({ state: 'closed' });
    // The closure does not end the funder's membership: only the new check stands between the funder and the purse.
    expect((await app.services.memberships.forMember(kid.partyId))!.status).toBe('active');

    const create = vi.spyOn(host.simulators.funding, 'createLoad');
    const r = await postLoad(funder, { memberPartyId: kid.partyId }, 'load-closed-0001');
    const unfunded = await unfundedRefusal(funder, 'load-unfunded-0001');
    expect(whole(r)).toEqual(whole(unfunded));
    expect(create).not.toHaveBeenCalled();
    expect(await app.services.transfers.byKey('load-closed-0001')).toBeUndefined();
    expect(await transfersTouching(kid.partyId)).toBe(0);
  });

  it('a closed payer is refused the same way, for themselves and as a funder of an active member', async () => {
    const closed = await register('+12125550421');
    const unfunded = await unfundedRefusal(closed, 'load-unfunded-0002');
    await close(closed, 'closure-payer-0001');
    const create = vi.spyOn(host.simulators.funding, 'createLoad');
    // The closure ended their sessions (T-2121): their token answers 401, and the service refuses the payer as it refuses an unfunded one.
    expect((await postLoad(closed, { memberPartyId: closed.partyId }, 'load-closed-payer1')).status).toBe(401);
    const own = { payerPartyId: closed.partyId, memberPartyId: closed.partyId, method: 'apple_pay' as const, amount: money(10_000n, 'USD'), paymentMethodId: 'pm_ok' };
    await expect(runLoad(app.services.loads, own, 'load-closed-payer2', NOW)).rejects.toMatchObject({ code: 'FORBIDDEN', message: (unfunded.body as { detail: string }).detail });
    expect(await transfersTouching(closed.partyId)).toBe(0);

    // The payer alone is closed: their member is active. Only the payer half of the check can refuse this.
    const funder = await register('+12125550422');
    const kid = await register('+12125550423');
    await fund(funder, kid, 'closed-funder');
    await close(funder, 'closure-funder-0001');
    const input = { payerPartyId: funder.partyId, memberPartyId: kid.partyId, method: 'apple_pay' as const, amount: money(10_000n, 'USD'), paymentMethodId: 'pm_ok' };
    await expect(runLoad(app.services.loads, input, 'load-closed-funder1', NOW)).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'You can load your own purse or one you fund' });
    expect(create).not.toHaveBeenCalled();
    expect(await app.services.transfers.byKey('load-closed-funder1')).toBeUndefined();
    expect(await transfersTouching(kid.partyId)).toBe(0);
  });

  it('an institution deposit is not refused, whoever its party ids name', async () => {
    const closed = await register('+12125550424');
    await close(closed, 'closure-deposit-0001');
    // `begin` skips the check for kind 'deposit' (the payee is an institution, not a member): a closed id stands in to prove it.
    const t = await app.services.loads.begin({ payerPartyId: closed.partyId, memberPartyId: closed.partyId, method: 'ach', amount: money(10_000n, 'USD'), kind: 'deposit' }, 'deposit-exempt-0001', NOW);
    expect(t).toMatchObject({ kind: 'deposit', state: 'created' });
  });

  it('a hosted load for a closed member makes no ensureAccount call and no transfer', async () => {
    const closed = await register('+12125550431');
    await close(closed, 'closure-hosted-0001');
    const s = app.services;
    const accounts = new FundingAccountSimulator();
    const ensure = vi.spyOn(accounts, 'ensureAccount');
    const sim = host.simulators.funding;
    const seen: unknown[] = [];
    const port: FundingPort = { createLoad: (i, k) => (seen.push(i), sim.createLoad(i, k)), getLoad: (id) => sim.getLoad(id), refund: (i, k) => sim.refund(i, k), getRefund: (id) => sim.getRefund(id), parseWebhook: (h, b) => sim.parseWebhook(h, b) };
    const details = { read: vi.fn(async () => ({ firstName: 'Test', lastName: 'Member', email: 'closed@example.test', mobile: '+14155551999' })) };
    const svc = new LoadService({ db, port, ledger: s.ledger, accounts: s.accounts, transfers: s.transfers, memberships: s.memberships, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'funding.ach': true }), provider: 'simulator-funding', fundingAccounts: accounts, details });
    await expect(svc.request(closed.partyId, { memberPartyId: closed.partyId, amount: USD_100, method: 'hosted', consent: true }, 'hosted-closed-0001', NOW, { payerIp: '203.0.113.7' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(ensure).not.toHaveBeenCalled();
    expect(details.read).not.toHaveBeenCalled();
    expect(seen).toHaveLength(0);
    expect(await transfersTouching(closed.partyId)).toBe(0);
  });

  it('an auto-reload rule left for a closed member is refused by begin: no row, no vendor call', async () => {
    const closed = await register('+12125550441');
    await close(closed, 'closure-reload-0001');
    const wallet = (await usd(closed.partyId)).id;
    // The closure disables the rule, so it is inserted directly, enabled, as a race or a restore could leave it.
    await db.query(
      `insert into ops.auto_reload (id, party_id, account_id, currency, enabled, threshold_minor, target_minor, method, payment_method_id, created_at, updated_at, market) values ($1, $2, $3, 'USD', true, 5000, 20000, 'card', 'pm_saved_1', $4, $4, 'US')`,
      [uuidv7(NOW), closed.partyId, wallet, NOW],
    );
    const create = vi.spyOn(host.simulators.funding, 'createLoad');
    const [rule] = (await app.services.autoReload.due(NOW)).filter((r) => r.partyId === closed.partyId);
    expect(rule).toBeDefined();
    await expect(app.services.autoReload.attempt(rule!, NOW)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(create).not.toHaveBeenCalled();
    expect(await transfersTouching(closed.partyId)).toBe(0);
  });

  it('a replay of a load created before the closure is not refused by begin', async () => {
    const funder = await register('+12125550451');
    const kid = await register('+12125550452');
    await fund(funder, kid, 'replay');
    const input = { payerPartyId: funder.partyId, memberPartyId: kid.partyId, method: 'apple_pay' as const, amount: money(10_000n, 'USD'), paymentMethodId: 'pm_ok' };
    const first = await runLoad(app.services.loads, input, 'load-replay-0001', NOW);
    expect(first.transfer.state).toBe('settled');
    await close(kid, 'closure-replay-0001');

    const again = await runLoad(app.services.loads, input, 'load-replay-0001', NOW);
    expect(again.transfer.id).toBe(first.transfer.id);
    // A new key for the same closed member is refused at creation.
    await expect(runLoad(app.services.loads, input, 'load-replay-0002', NOW)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await app.services.transfers.byKey('load-replay-0002')).toBeUndefined();
  });
});
