// T-1431 (TST-PAY-002, TST-PAY-005): the plan's P2P usage is consumed inside the journal transaction that moves the money, so a send over
// the plan fails before anything moves and a settled send is never answered with a refusal. P1 two racing sends against the plan; P2 the
// same key after a run died past `settle`; P3 the refusal is under the lock; P4 a notify failure after `settle`; P5 the held path (hold
// consumes, cancel gives back once, release consumes nothing); P6 no membership (the phase 1 shape: the risk path, no billing row).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DomainError, money } from '@zuz/domain';
import { SIM_OTP_CODE, SimPasskeyDevice } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { runLoad } from '../wallet/loads.ts';
import { HOLD_MS, P2pHoldService } from './holds.ts';
import { P2P_ENTITLEMENT } from './limits.ts';
import { P2pSendService, runSend, settleKey, type SendActivities, type SendInput } from './send.ts';

let db: TestDatabase;
let app: App;
let host: SimulatorHost;
const NOW = new Date('2026-11-10T09:00:00Z');

interface Member {
  partyId: string;
  access: string;
  stepUp: string;
}

async function register(phone: string): Promise<Member> {
  const s = app.services;
  const started = await s.otp.start({ phone, locale: 'he' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Noa' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Noa', response: await device.register(r1.options!) });
  const access = r2.tokens!.accessToken;
  const principal = await s.tokens.verifyAccess(access);
  const su = await s.stepUp.start(principal);
  const stepUp = (await s.stepUp.complete(principal, await device.authenticate(su.options))).stepUpToken;
  const session = await s.kyc.start(principal.partyId, 'T1', `kyc-${principal.partyId}`, NOW);
  await dispatch(app, { method: 'POST', url: '/v1/hooks/kyc', headers: { 'x-sim-signature': 'sim' }, rawBody: JSON.stringify({ eventId: `evt-kyc-${principal.partyId}`, sessionId: session.sessionId, status: 'approved' }), now: NOW });
  return { partyId: principal.partyId, access, stepUp };
}

/** Every key whose send answered an error: none of them may end up settled (checked last). */
const refused: string[] = [];
const send = async (from: Member, body: Record<string, unknown>, key: string, now = NOW) => {
  const r = await dispatch(app, { method: 'POST', url: '/v1/transfers', headers: { authorization: `Bearer ${from.access}`, 'idempotency-key': key, 'x-step-up': from.stepUp }, rawBody: JSON.stringify(body), now });
  if (r.status >= 400) refused.push(key);
  return r;
};
const cancel = (m: Member, id: string, key: string) => dispatch(app, { method: 'POST', url: `/v1/transfers/${id}/cancel`, headers: { authorization: `Bearer ${m.access}`, 'idempotency-key': key }, rawBody: '', now: NOW });
const ils = (minor: bigint) => ({ minor: minor.toString(), currency: 'ILS' });
const input = (from: Member, to: Member, minor: bigint): SendInput => ({ fromPartyId: from.partyId, toPartyId: to.partyId, amount: money(minor, 'ILS') });
const fund = (m: Member, minor: bigint) => runLoad(app.services.loads, { payerPartyId: m.partyId, memberPartyId: m.partyId, method: 'card', amount: money(minor, 'ILS'), paymentMethodId: 'pm_ok' }, `fund-${m.partyId}-${minor}`, NOW);
const available = async (m: Member) => (await app.services.accounts.purses(m.partyId)).find((p) => p.currency === 'ILS')!.available.minor;
const stateOf = async (key: string) => (await app.services.transfers.byKey(key))?.state;
const journalsOf = async (key: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, [settleKey(key)])).rows[0]!.n;

let planSeq = 0;
/** A trusted sender with an active membership whose plan limits `p2p.monthlySendMinor` to `limit` a month. */
async function planned(phone: string, limit: bigint, funds: bigint): Promise<Member> {
  const m = await register(phone);
  await app.services.p2pLimits.setTier(m.partyId, 'trusted', 'staff:ops-1', 'test', NOW);
  const code = `plan-usage-${(planSeq += 1)}`;
  await app.services.plans.ensurePlan(code, code);
  await app.services.plans.createVersion({ planCode: code, price: money(4_900n, 'USD'), termMonths: 10, entitlements: { [P2P_ENTITLEMENT]: { limit: limit.toString(), unit: 'minor', period: 'month' } }, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
  const ms = await app.services.memberships.create({ idempotencyKey: `m-${m.partyId}`, memberPartyId: m.partyId, funderPartyId: m.partyId, funderEmail: 'a@example.com', planCode: code }, NOW);
  await app.services.memberships.setStatus(ms.id, 'active', NOW);
  await fund(m, funds);
  return m;
}
const membershipId = async (m: Member) => (await app.services.memberships.forMember(m.partyId))!.id;
const usedOf = async (m: Member): Promise<bigint> => BigInt((await db.query<{ used: string }>(`select used::text as used from billing.entitlement_usage where membership_id = $1 and key = $2`, [await membershipId(m), P2P_ENTITLEMENT])).rows[0]?.used ?? '0');
const rowsOf = async (m: Member, like: string) => (await db.query<{ k: string; amount: string }>(`select idempotency_key as k, amount::text as amount from billing.entitlement_consumption where membership_id = $1 and idempotency_key like $2 order by 1`, [await membershipId(m), like])).rows;
const billingRows = async () => (await db.query<{ n: number }>(`select ((select count(*) from billing.entitlement_usage) + (select count(*) from billing.entitlement_consumption))::int as n`)).rows[0]!.n;

/** Lets `n` sends pass the early limit check, and holds them there until all have arrived: both then reach the posting transaction. */
async function overlapping<T>(n: number, fn: () => Promise<T>): Promise<T> {
  const limits = app.services.p2pLimits;
  const real = limits.check.bind(limits);
  let arrived = 0;
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  limits.check = async (...a: Parameters<typeof real>) => {
    const d = await real(...a);
    arrived += 1;
    if (arrived >= n) open();
    await gate;
    return d;
  };
  try {
    return await fn();
  } finally {
    limits.check = real;
  }
}

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost();
  app = createApp({ db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'p2p.enabled': true }) });
}, 60_000);
afterAll(async () => db.close());

describe('the plan usage is consumed with the money (TST-PAY-002, TST-PAY-005)', () => {
  it('P1: two racing sends against the plan: exactly one settles, the other is refused before anything moves', async () => {
    const a = await planned('+972502000001', 60_000n, 500_000n);
    const b = await register('+972502000002');
    const [k1, k2] = [`p1-1-${a.partyId}`, `p1-2-${a.partyId}`];
    const [r1, r2] = await overlapping(2, () => Promise.all([send(a, { toPartyId: b.partyId, amount: ils(40_000n) }, k1), send(a, { toPartyId: b.partyId, amount: ils(40_000n) }, k2)]));
    const won = [r1, r2].filter((r) => r.status === 201);
    const lost = [r1, r2].filter((r) => r.status !== 201);
    expect(won).toHaveLength(1);
    expect(won[0]!.body).toMatchObject({ state: 'settled' });
    expect(lost).toHaveLength(1);
    const loserKey = r1.status === 201 ? k2 : k1;
    const winnerKey = r1.status === 201 ? k1 : k2;
    expect(await app.services.transfers.byKey(loserKey)).toMatchObject({ state: 'failed', failureCode: 'LIMIT_EXCEEDED' });
    expect(await journalsOf(loserKey)).toBe(0);
    expect(await journalsOf(winnerKey)).toBe(1);
    expect(lost[0]!.body).toMatchObject({ status: 422, code: 'LIMIT_EXCEEDED', remaining: '20000', currency: 'ILS', limitedBy: 'entitlement' });
    expect(await available(a)).toBe(460_000n);
    expect(await usedOf(a)).toBe(40_000n);
    expect(await rowsOf(a, '%:usage')).toEqual([{ k: `${winnerKey}:usage`, amount: '40000' }]);

    // Enter less: a new key is judged against what really moved.
    expect((await send(a, { toPartyId: b.partyId, amount: ils(20_001n) }, `p1-3-${a.partyId}`)).body).toMatchObject({ code: 'LIMIT_EXCEEDED', remaining: '20000', limitedBy: 'entitlement' });
    expect((await send(a, { toPartyId: b.partyId, amount: ils(20_000n) }, `p1-4-${a.partyId}`)).status).toBe(201);
    expect(await available(a)).toBe(440_000n);
    expect(await usedOf(a)).toBe(60_000n);
  });

  it('P2: the same key after a run died past settle: every retry answers the settled transfer and usage is recorded once', async () => {
    const a = await planned('+972502000003', 60_000n, 500_000n);
    const b = await register('+972502000004');
    const key = `p2-${a.partyId}`;
    let die = true;
    const flaky = Object.create(app.services.p2p, {
      settle: {
        value: async (t: Parameters<SendActivities['settle']>[0], j: string, n: Date) => {
          const settled = await app.services.p2p.settle(t, j, n);
          if (die) {
            die = false;
            throw new Error('process died');
          }
          return settled;
        },
      },
    }) as SendActivities;
    await expect(runSend(flaky, input(a, b, 40_000n), key, NOW)).rejects.toThrow('process died');
    expect(await stateOf(key)).toBe('settled');
    const id = (await app.services.transfers.byKey(key))!.id;
    for (let i = 0; i < 3; i += 1) {
      const r = await send(a, { toPartyId: b.partyId, amount: ils(40_000n) }, key);
      expect(r.status).toBe(201);
      expect(r.body).toMatchObject({ id, state: 'settled' });
    }
    expect(await usedOf(a)).toBe(40_000n);
    expect(await rowsOf(a, `${key}:usage`)).toHaveLength(1);
    expect(await available(a)).toBe(460_000n);
  });

  it('P3: the refusal is under the lock: a send run without the early check fails before anything posts', async () => {
    const a = await planned('+972502000005', 60_000n, 500_000n);
    const b = await register('+972502000006');
    expect((await send(a, { toPartyId: b.partyId, amount: ils(50_000n) }, `p3-first-${a.partyId}`)).status).toBe(201);
    const key = `p3-${a.partyId}`;
    const err = await runSend(app.services.p2p, input(a, b, 20_000n), key, NOW).catch((e: unknown) => e);
    refused.push(key);
    expect(await stateOf(key)).toBe('failed');
    expect(err).toBeInstanceOf(DomainError);
    expect(err).toMatchObject({ code: 'LIMIT_EXCEEDED', extra: { limitedBy: 'entitlement', remaining: '10000', currency: 'ILS' } });
    expect(await journalsOf(key)).toBe(0);
    expect(await available(a)).toBe(450_000n);
    expect(await available(b)).toBe(50_000n);
    expect(await rowsOf(a, `${key}:usage`)).toEqual([]);
    expect(await usedOf(a)).toBe(50_000n);
  });

  it('P4: a notify failure after settle is caught: the send is the settled transfer, once', async () => {
    const a = await planned('+972502000007', 60_000n, 500_000n);
    const b = await register('+972502000008');
    const key = `p4-${a.partyId}`;
    const noticeGate = { send: () => Promise.reject(new DomainError('PROVIDER_UNAVAILABLE', 'notify is down')) };
    const s = app.services;
    const svc = new P2pSendService({ db, ledger: s.ledger, accounts: s.accounts, transfers: s.transfers, limits: s.p2pLimits, holds: new P2pHoldService(db, s.ledger, s.accounts, s.transfers), kyc: s.kyc, identity: s.identity, noticeGate, preferences: s.preferences, rates: s.rates, markups: s.fx });
    const run = await runSend(svc, input(a, b, 30_000n), key, NOW);
    expect(run).toMatchObject({ notified: false, transfer: { state: 'settled' } });
    const r = await send(a, { toPartyId: b.partyId, amount: ils(30_000n) }, key);
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ id: run.transfer.id, state: 'settled' });
    expect(await usedOf(a)).toBe(30_000n);
    expect(await rowsOf(a, `${key}:usage`)).toHaveLength(1);
  });

  it('P5: the held path: the hold consumes, a cancel gives it back once, the release consumes nothing', async () => {
    const a = await planned('+972502000009', 100_000n, 500_000n);
    const b = await register('+972502000010');
    const c = await register('+972502000011');
    const key = `p5-${a.partyId}`;
    const held = await send(a, { toPartyId: c.partyId, amount: ils(60_000n) }, key);
    expect(held.body).toMatchObject({ state: 'pending_hold' });
    expect(await usedOf(a)).toBe(60_000n);
    expect(await rowsOf(a, `${key}:usage`)).toEqual([{ k: `${key}:usage`, amount: '60000' }]);

    const over = `p5-over-${a.partyId}`;
    expect((await send(a, { toPartyId: b.partyId, amount: ils(50_000n) }, over)).body).toMatchObject({ status: 422, code: 'LIMIT_EXCEEDED', remaining: '40000', limitedBy: 'entitlement' });
    expect(await stateOf(over)).not.toBe('settled');
    expect(await available(a)).toBe(440_000n);

    // (a) The cancel gives the usage back once.
    const id = (held.body as { id: string }).id;
    expect((await cancel(a, id, `p5-cancel-1-${a.partyId}`)).status).toBe(200);
    expect(await usedOf(a)).toBe(0n);
    expect(await rowsOf(a, `${key}:usage:return`)).toEqual([{ k: `${key}:usage:return`, amount: '-60000' }]);
    expect((await cancel(a, id, `p5-cancel-2-${a.partyId}`)).status).toBe(200);
    expect(await usedOf(a)).toBe(0n);
    expect(await rowsOf(a, `${key}:usage:return`)).toHaveLength(1);
    expect((await send(a, { toPartyId: b.partyId, amount: ils(50_000n) }, `p5-after-${a.partyId}`)).status).toBe(201);

    // (b) A release consumes nothing more: D's hold consumed 60,000 and the settled send still counts 60,000.
    const d = await planned('+972502000012', 100_000n, 500_000n);
    const e = await register('+972502000013');
    const dKey = `p5-d-${d.partyId}`;
    expect((await send(d, { toPartyId: e.partyId, amount: ils(60_000n) }, dKey)).body).toMatchObject({ state: 'pending_hold' });
    expect(await usedOf(d)).toBe(60_000n);
    const later = new Date(NOW.getTime() + HOLD_MS + 1);
    expect(await runSend(app.services.p2p, input(d, e, 60_000n), dKey, later)).toMatchObject({ transfer: { state: 'settled' } });
    expect(await usedOf(d)).toBe(60_000n);
    expect(await rowsOf(d, `${dKey}:usage%`)).toEqual([{ k: `${dKey}:usage`, amount: '60000' }]);
  });

  it('P6 (pin): no membership: the risk limit alone binds two racing sends, and no billing row is written', async () => {
    const a = await register('+972502000014');
    const b = await register('+972502000015');
    await fund(a, 500_000n);
    expect((await send(a, { toPartyId: b.partyId, amount: ils(30_000n) }, `p6-0-${a.partyId}`)).status).toBe(201);
    const before = await billingRows();
    // Distinct creation times: the risk recount orders by (created_at, id), and uuidv7 ids of one millisecond tie.
    const [k1, k2] = [`p6-1-${a.partyId}`, `p6-2-${a.partyId}`];
    const [r1, r2] = await overlapping(2, () => Promise.all([send(a, { toPartyId: b.partyId, amount: ils(40_000n) }, k1), send(a, { toPartyId: b.partyId, amount: ils(40_000n) }, k2, new Date(NOW.getTime() + 1_000))]));
    expect([r1, r2].filter((r) => r.status === 201)).toHaveLength(1);
    expect([r1, r2].find((r) => r.status !== 201)!.body).toMatchObject({ status: 422, code: 'LIMIT_EXCEEDED', remaining: '30000', limitedBy: 'risk' });
    const loserKey = r1.status === 201 ? k2 : k1;
    expect(await app.services.transfers.byKey(loserKey)).toMatchObject({ state: 'failed', failureCode: 'LIMIT_EXCEEDED' });
    expect(await journalsOf(loserKey)).toBe(0);
    expect(await available(a)).toBe(430_000n);
    expect(await billingRows()).toBe(before);
  });

  it('no send that answered an error has a settled transfer', async () => {
    expect(refused.length).toBeGreaterThan(0);
    for (const k of refused) expect({ k, state: await stateOf(k) }).not.toMatchObject({ state: 'settled' });
  });
});

