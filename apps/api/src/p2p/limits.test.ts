// P2P limits (T-0505, REQ-PAY-002). TST-PAY-002: ₪1,200 against ₪1,000 remaining → LIMIT_EXCEEDED
// carrying the remaining amount, the lower of the plan's entitlement and the risk tier; usage is this
// month's sends that did not fail; a staff tier change moves the cap.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { BillingSimulator } from '@zuz/ports';
import { EntitlementService } from '../billing/entitlements.ts';
import { MembershipService } from '../billing/memberships.ts';
import { PlanService } from '../billing/plans.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { TransferService } from '../transfers/service.ts';
import { insertSend, mintSendIds, moveSend, type SendState } from '../wallet/per-diem-send-store.ts';
import { P2P_ENTITLEMENT, P2pLimitService } from './limits.ts';

let db: TestDatabase;
let limits: P2pLimitService;
let entitlements: EntitlementService;
let memberships: MembershipService;
let transfers: TransferService;
const NOW = new Date('2026-11-10T09:00:00Z');

beforeAll(async () => {
  db = await createTestDatabase();
  const plans = new PlanService(db);
  memberships = new MembershipService(db, plans, new BillingSimulator());
  transfers = new TransferService(db);
  entitlements = new EntitlementService(db, plans);
  limits = new P2pLimitService(db, memberships, entitlements, plans);
  await plans.ensurePlan('club', 'Zuz');
  await plans.createVersion({ planCode: 'club', price: money(4_900n, 'USD'), termMonths: 10, entitlements: { [P2P_ENTITLEMENT]: { limit: '250000', unit: 'minor', period: 'month' } }, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
  await plans.ensurePlan('basic', 'Basic');
  await plans.createVersion({ planCode: 'basic', price: money(900n, 'USD'), termMonths: 10, entitlements: {}, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
}, 60_000);
afterAll(async () => db.close());

const sent = async (from: string, minor: bigint, state: 'settled' | 'failed' | 'submitted' = 'settled', at = NOW) => {
  const t = await transfers.create({ idempotencyKey: `p2p-${from}-${minor}-${state}-${at.getTime()}`, kind: 'p2p', fromPartyId: from, toPartyId: uuidv7(at), amount: money(minor, 'ILS') }, at);
  await transfers.apply(t.id, 'submit', at);
  if (state === 'settled') await transfers.apply(t.id, 'settle', at);
  if (state === 'failed') await transfers.apply(t.id, 'fail', at, { failureCode: 'x' });
  return t;
};

describe('TST-PAY-002', () => {
  it('a member without a plan entitlement is bound by the risk tier: new is ₪1,000 a month', async () => {
    const p = uuidv7(NOW);
    const d = await limits.decide(p, money(120_000n, 'ILS'), NOW);
    expect(d).toMatchObject({ allowed: false, tier: 'new', limitedBy: 'risk', remaining: money(100_000n, 'ILS'), risk: { limit: money(100_000n, 'ILS'), used: money(0n, 'ILS') } });
    expect(d.entitlement).toBeUndefined();
    await expect(limits.check(p, money(120_000n, 'ILS'), NOW)).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED', extra: { remaining: '100000', currency: 'ILS', limitedBy: 'risk' } });
    expect((await limits.check(p, money(100_000n, 'ILS'), NOW)).allowed).toBe(true);
  });

  it('this month\'s sends count against the tier, failed ones and last month\'s do not; a basic plan adds no cap', async () => {
    const p = uuidv7(NOW);
    const m = await memberships.create({ idempotencyKey: `m-basic-${p}`, memberPartyId: p, funderPartyId: p, funderEmail: 'b@example.com', planCode: 'basic' }, NOW);
    await memberships.setStatus(m.id, 'active', NOW);
    await sent(p, 40_000n);
    await sent(p, 30_000n, 'submitted');
    await sent(p, 50_000n, 'failed');
    await sent(p, 90_000n, 'settled', new Date('2026-10-20T09:00:00Z'));
    const d = await limits.decide(p, money(30_000n, 'ILS'), NOW);
    expect(d).toMatchObject({ allowed: true, limitedBy: 'risk', remaining: money(30_000n, 'ILS'), risk: { used: money(70_000n, 'ILS') } });
    expect(d.entitlement).toBeUndefined();
    await expect(limits.check(p, money(30_001n, 'ILS'), NOW)).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED', extra: { remaining: '30000' } });
    // USD is its own cap.
    expect((await limits.decide(p, money(30_000n, 'USD'), NOW)).remaining).toEqual(money(30_000n, 'USD'));
  });

  it('the lower of entitlement and tier wins: ₪1,200 against ₪1,000 remaining is refused with ₪1,000', async () => {
    const p = uuidv7(NOW);
    const m = await memberships.create({ idempotencyKey: `m-club-${p}`, memberPartyId: p, funderPartyId: p, funderEmail: 'c@example.com', planCode: 'club' }, NOW);
    await memberships.setStatus(m.id, 'active', NOW);
    // Plan: ₪2,500 a month; tier new: ₪1,000. The tier binds.
    let d = await limits.decide(p, money(120_000n, 'ILS'), NOW);
    expect(d).toMatchObject({ allowed: false, limitedBy: 'risk', remaining: money(100_000n, 'ILS'), entitlement: { limit: money(250_000n, 'ILS'), remaining: money(250_000n, 'ILS') } });
    await expect(limits.check(p, money(120_000n, 'ILS'), NOW)).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED', extra: { remaining: '100000', limitedBy: 'risk' } });

    // Trusted tier: ₪20,000; now the plan's ₪2,500 binds, less what the plan already recorded.
    await limits.setTier(p, 'trusted', 'staff:ops-1', 'long-standing member', NOW);
    await entitlements.consume(m, P2P_ENTITLEMENT, 150_000n, `usage-${p}-1`, NOW);
    await entitlements.consume(m, P2P_ENTITLEMENT, 150_000n, `usage-${p}-1`, NOW); // the same key records nothing more
    d = await limits.decide(p, money(120_000n, 'ILS'), NOW);
    expect(d).toMatchObject({ allowed: false, tier: 'trusted', limitedBy: 'entitlement', remaining: money(100_000n, 'ILS'), entitlement: { remaining: money(100_000n, 'ILS') }, risk: { limit: money(2_000_000n, 'ILS') } });
    await expect(limits.check(p, money(120_000n, 'ILS'), NOW)).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED', extra: { remaining: '100000', limitedBy: 'entitlement' } });
    expect((await limits.check(p, money(100_000n, 'ILS'), NOW)).allowed).toBe(true);
    await expect(limits.setTier(p, 'standard', 'staff:ops-1', '  ', NOW)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(await limits.tierOf(p)).toBe('trusted');
  });
});

/** A per-diem send recorded by the store alone, in the state asked for. */
const perDiem = async (from: string, minor: bigint, state: SendState = 'started', at = NOW) => {
  const start = state === 'held' || state === 'cancelled' ? 'held' : 'started';
  const s = await db.transaction((tx) =>
    insertSend(tx, mintSendIds(at), { fromPartyId: from, idempotencyKey: `pd-${randomUUID()}`, senderEnrolmentId: randomUUID(), recipientEnrolmentId: randomUUID(), toPartyId: randomUUID(), amount: money(minor, 'USD'), market: 'IL', state: start, ...(start === 'held' ? { holdReleasesAt: at } : {}), now: at }),
  );
  if (state !== start) await db.transaction((tx) => moveSend(tx, s.id, start, state, { now: at }));
  return s;
};
const ledgerSend = async (from: string, minor: bigint, events: readonly ('submit' | 'settle' | 'fail' | 'hold' | 'cancel' | 'reverse')[], at = NOW) => {
  const t = await transfers.create({ idempotencyKey: `l-${randomUUID()}`, kind: 'p2p', fromPartyId: from, toPartyId: uuidv7(at), amount: money(minor, 'USD') }, at);
  for (const e of events) await transfers.apply(t.id, e, at, e === 'hold' ? { holdReleasesAt: at } : {});
  return t;
};
const usedOf = async (p: string) => (await limits.decide(p, money(1n, 'USD'), NOW)).risk.used.minor;
/**
 * What the posting transaction counts besides the send it judges: a probe send larger than any cap, created after everything else, is refused with
 * what is left of the new tier's 300.00.
 */
const recheckUsed = async (p: string): Promise<bigint> => {
  const t = await ledgerSend(p, 1_000_000n, ['submit'], new Date(NOW.getTime() + 1_000));
  const refused = (await db.transaction((tx) => limits.recheckRisk(tx, p, t, NOW)).then(() => undefined, (e: unknown) => e)) as { code: string; extra: { remaining: string } };
  await transfers.apply(t.id, 'fail', NOW, { failureCode: 'x' });
  expect(refused.code).toBe('LIMIT_EXCEEDED');
  return 30_000n - BigInt(refused.extra.remaining);
};

describe('one monthly limit for both rails (TST-PAY-002, T-1731)', () => {
  it.each(['held', 'started', 'settled'] as const)('100.00 on the ledger and 100.00 in a %s per-diem send are 200.00 used', async (state) => {
    const p = uuidv7(NOW);
    await ledgerSend(p, 10_000n, ['submit', 'settle']);
    await perDiem(p, 10_000n, state);
    expect(await usedOf(p)).toBe(20_000n);
    expect(await recheckUsed(p)).toBe(20_000n);
    await expect(limits.check(p, money(10_001n, 'USD'), NOW)).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED', extra: { remaining: '10000', limitedBy: 'risk' } });
  });

  it('each send counts once or not at all: returned, failed, cancelled and reversed count nothing on either rail', async () => {
    const p = uuidv7(NOW);
    for (const state of ['returned', 'failed', 'cancelled'] as const) await perDiem(p, 7_000n, state);
    await ledgerSend(p, 1n, ['fail']);
    await ledgerSend(p, 2n, ['submit', 'hold', 'cancel']);
    await ledgerSend(p, 4n, ['submit', 'settle', 'reverse']);
    expect(await usedOf(p)).toBe(0n);
    await ledgerSend(p, 8n, []);
    await ledgerSend(p, 16n, ['submit']);
    await ledgerSend(p, 32n, ['submit', 'hold']);
    await ledgerSend(p, 64n, ['submit', 'settle']);
    await perDiem(p, 128n, 'held');
    await perDiem(p, 256n, 'started');
    await perDiem(p, 512n, 'settled');
    expect(await usedOf(p)).toBe(1_016n);
    expect(await recheckUsed(p)).toBe(1_016n);
  });

  it('a move\'s one-party legs are not counted beside their send', async () => {
    const p = uuidv7(NOW);
    const s = await perDiem(p, 5_000n, 'settled');
    const out = await transfers.create({ idempotencyKey: `${s.workflowId}:out`, kind: 'p2p', fromPartyId: p, amount: money(5_000n, 'USD') }, NOW);
    await transfers.apply(out.id, 'submit', NOW);
    await transfers.apply(out.id, 'settle', NOW);
    await transfers.create({ idempotencyKey: `${s.workflowId}:undo`, kind: 'p2p', toPartyId: p, amount: money(5_000n, 'USD') }, NOW);
    expect(await usedOf(p)).toBe(5_000n);
    expect(await recheckUsed(p)).toBe(5_000n);
  });

  it('last month\'s per-diem sends, another member\'s and ILS stay separate', async () => {
    const p = uuidv7(NOW);
    await perDiem(p, 9_000n, 'settled', new Date('2026-10-31T23:59:59Z'));
    await perDiem(uuidv7(NOW), 9_000n);
    await perDiem(p, 3_000n, 'settled', new Date('2026-11-01T00:00:00Z'));
    expect(await usedOf(p)).toBe(3_000n);
    expect((await limits.decide(p, money(1n, 'ILS'), NOW)).risk.used.minor).toBe(0n);
  });

  it('the recheck counts every live per-diem send, also one recorded after the send it judges', async () => {
    const p = uuidv7(NOW);
    const t = await ledgerSend(p, 15_000n, ['submit']);
    await db.transaction((tx) => limits.recheckRisk(tx, p, t, NOW));
    await perDiem(p, 20_000n, 'started', new Date(NOW.getTime() + 60_000));
    await expect(db.transaction((tx) => limits.recheckRisk(tx, p, t, NOW))).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED', extra: { remaining: '10000', currency: 'USD', limitedBy: 'risk' } });
  });
});

describe('admitPerDiem and giveBack (TST-PAY-002, T-1731)', () => {
  const member = async (planLimit?: string) => {
    const p = uuidv7(NOW);
    if (!planLimit) return { p, plan: undefined };
    const code = `pd-${randomUUID()}`;
    const plans = new PlanService(db);
    await plans.ensurePlan(code, code);
    await plans.createVersion({ planCode: code, price: money(900n, 'USD'), termMonths: 10, entitlements: { [P2P_ENTITLEMENT]: { limit: planLimit, unit: 'minor', period: 'month' } }, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
    const m = await memberships.create({ idempotencyKey: `m-${p}`, memberPartyId: p, funderPartyId: p, funderEmail: 'd@example.com', planCode: code }, NOW);
    await memberships.setStatus(m.id, 'active', NOW);
    return { p, plan: await limits.planFor(p) };
  };
  const admit = (p: string, minor: bigint, plan: Awaited<ReturnType<P2pLimitService['planFor']>>, key = `${randomUUID()}:usage`) =>
    db.transaction((tx) => limits.admitPerDiem(tx, p, money(minor, 'USD'), plan, key, NOW));
  const consumed = async (key: string) => (await db.query<{ amount: string }>('select amount::text as amount from billing.entitlement_consumption where idempotency_key = $1', [key])).rows[0]?.amount;

  it('admits up to the monthly risk limit, counting both rails, and refuses one cent over', async () => {
    const { p } = await member();
    await ledgerSend(p, 10_000n, ['submit']);
    await perDiem(p, 10_000n, 'held');
    await admit(p, 10_000n, undefined);
    await expect(admit(p, 10_001n, undefined)).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED', extra: { remaining: '10000', currency: 'USD', limitedBy: 'risk' } });
  });

  it('consumes the plan\'s usage under the given key; the lower cap is the one refused with, as on the ledger', async () => {
    const low = await member('8000');
    await admit(low.p, 5_000n, low.plan, 'low-1:usage');
    expect(await consumed('low-1:usage')).toBe('5000');
    await expect(admit(low.p, 3_001n, low.plan, 'low-2:usage')).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED', extra: { remaining: '3000', currency: 'USD', limitedBy: 'entitlement' } });
    expect(await consumed('low-2:usage')).toBeUndefined();
    // Over both caps: the lower one answers, as decide does.
    await expect(admit(low.p, 40_000n, low.plan)).rejects.toMatchObject({ extra: { remaining: '3000', limitedBy: 'entitlement' } });
    const high = await member('90000');
    await expect(admit(high.p, 40_000n, high.plan)).rejects.toMatchObject({ extra: { remaining: '30000', limitedBy: 'risk' } });
  });

  it('giveBack in the caller\'s transaction returns the usage once, and not at all when that transaction rolls back', async () => {
    const { p, plan } = await member('8000');
    await admit(p, 8_000n, plan, 'back-1:usage');
    await expect(
      db.transaction(async (tx) => {
        await limits.giveBack('back-1:usage', tx);
        throw new Error('roll back');
      }),
    ).rejects.toThrow('roll back');
    expect(await consumed('back-1:usage:return')).toBeUndefined();
    await db.transaction((tx) => limits.giveBack('back-1:usage', tx));
    await limits.giveBack('back-1:usage');
    expect(await consumed('back-1:usage:return')).toBe('-8000');
    await admit(p, 8_000n, plan);
  });
});

describe('setTier on a caller\'s transaction (T-1911)', () => {
  it('commits with the transaction and leaves no row when it rolls back', async () => {
    const p = uuidv7(NOW);
    await expect(db.transaction(async (tx) => {
      await limits.setTier(p, 'trusted', 'staff:ops-1', 'test', NOW, tx);
      expect(await limits.tierOf(p, tx)).toBe('trusted');
      throw new Error('rolled back');
    })).rejects.toThrow('rolled back');
    expect((await db.query('select 1 from ops.risk_tier where party_id = $1', [p])).rows).toEqual([]);
  });
});
