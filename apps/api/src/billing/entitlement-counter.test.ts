// T-1429 (TST-PAY-002, TST-ESIM-002): the entitlement counter's write is its check. C1 a caller's transaction, C2 giveBack, C3 an over-limit first
// consume, C4 today's refusals and the replay kept, C5 (T-2173) two orders against one credit. PGlite is one connection, so the overlapping races
// themselves are the real-Postgres probe `entitlement-counter.pg.test.ts` (G1-G6).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { BillingSimulator } from '@zuz/ports';
import { CreditService } from '../addons/credit.ts';
import { AddonOrderService } from '../addons/orders.ts';
import { AccountService } from '../ledger/accounts.ts';
import { PostgresLedger } from '../ledger/post.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { EntitlementService, type MembershipRef } from './entitlements.ts';
import { MembershipService } from './memberships.ts';
import { PlanService } from './plans.ts';

let db: TestDatabase;
let svc: EntitlementService;
let memberships: MembershipService;
const now = new Date('2026-11-10T10:00:00Z');
const KEY = 't.cap';
const CAP = { [KEY]: { limit: '100', unit: 'minor' as const, period: 'month' as const } };

beforeAll(async () => {
  db = await createTestDatabase();
  const plans = new PlanService(db);
  svc = new EntitlementService(db, plans);
  memberships = new MembershipService(db, plans, new BillingSimulator());
  for (const [code, ents] of [['capped', CAP], ['nokey', { other: CAP[KEY] }]] as const) {
    await plans.ensurePlan(code, code);
    await plans.createVersion({ planCode: code, price: money(4_900n, 'USD'), termMonths: 10, entitlements: ents, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
  }
}, 60_000);
afterAll(async () => db.close());

async function member(planCode = 'capped'): Promise<MembershipRef> {
  const memberPartyId = uuidv7();
  return memberships.create({ idempotencyKey: `m-${memberPartyId}`, memberPartyId, funderPartyId: uuidv7(), funderEmail: 'funder@example.com', planCode }, now);
}
const rows = async (m: MembershipRef) => ({
  usage: (await db.query<{ used: string }>('select used::text as used from billing.entitlement_usage where membership_id = $1', [m.id])).rows.map((r) => r.used),
  consumption: (await db.query<{ idempotency_key: string; amount: string }>('select idempotency_key, amount::text as amount from billing.entitlement_consumption where membership_id = $1 order by idempotency_key', [m.id])).rows,
});
const key = () => `k-${uuidv7()}`;

describe('C1 a caller\'s transaction', () => {
  it('consume(..., db) inside a transaction that throws leaves no usage row and no consumption row', async () => {
    const m = await member();
    const k = key();
    await expect(db.transaction(async (tx) => {
      await svc.consume(m, KEY, 60n, k, now, tx);
      throw new Error('caller failed after the consume');
    })).rejects.toThrow('caller failed');
    expect(await rows(m)).toEqual({ usage: [], consumption: [] });
  });

  it('the same call in a transaction that commits leaves both rows', async () => {
    const m = await member();
    const k = key();
    const d = await db.transaction((tx) => svc.consume(m, KEY, 60n, k, now, tx));
    expect(d.remaining).toBe(40n);
    expect(await rows(m)).toEqual({ usage: ['60'], consumption: [{ idempotency_key: k, amount: '60' }] });
  });
});

describe('C2 giveBack', () => {
  it('hands one consumption back once: one -amount row under the return key, used lowered once, and a key never consumed writes nothing', async () => {
    const m = await member();
    const k = key();
    const back = `${k}:back`;
    const other = key();
    await svc.consume(m, KEY, 60n, k, now);
    await svc.consume(m, KEY, 30n, other, now);
    await svc.giveBack(k, back);
    await svc.giveBack(k, back);
    const r = await rows(m);
    // 90 used, 60 handed back once: 30 (a second decrement would leave 0).
    expect(r.usage).toEqual(['30']);
    expect(r.consumption).toEqual([{ idempotency_key: k, amount: '60' }, { idempotency_key: other, amount: '30' }, { idempotency_key: back, amount: '-60' }].sort((a, b) => (a.idempotency_key < b.idempotency_key ? -1 : 1)));
    const stray = key();
    await svc.giveBack(stray, `${stray}:back`);
    expect((await rows(m)).consumption).toHaveLength(3);
    expect((await db.query('select 1 from billing.entitlement_consumption where idempotency_key = $1', [`${stray}:back`])).rowCount).toBe(0);
    expect((await svc.can(m, KEY, 70n, now)).allowed).toBe(true);
    expect((await svc.can(m, KEY, 71n, now)).allowed).toBe(false);
  });
});

describe('C6 countAgain (T-2261, TST-BIL-003)', () => {
  it('counts a handed-back consumption once, in its own period, past the limit and whatever the membership is now', async () => {
    const m = await member();
    const k = key();
    await svc.consume(m, KEY, 60n, k, now);
    await svc.giveBack(k, `${k}:return`);
    await svc.consume(m, KEY, 100n, key(), now);
    await db.query(`update billing.membership set status = 'cancelled' where id = $1`, [m.id]);
    const again = (): Promise<void> => db.transaction((tx) => svc.countAgain(k, [`${k}:other`, `${k}:return`], `${k}:late`, tx, 70n));
    await again();
    await again();
    expect((await rows(m)).usage).toEqual(['170']);
    expect((await db.query<{ amount: string; period: string }>('select amount::text as amount, period_start::text as period from billing.entitlement_consumption where idempotency_key = $1', [`${k}:late`])).rows).toEqual([{ amount: '70', period: '2026-11-01' }]);
  });

  it('without an amount counts what was consumed; a consumption not handed back, or a key never consumed, writes nothing', async () => {
    const m = await member();
    const k = key();
    await svc.consume(m, KEY, 60n, k, now);
    await db.transaction((tx) => svc.countAgain(k, [`${k}:return`], `${k}:again`, tx));
    expect(await rows(m)).toEqual({ usage: ['60'], consumption: [{ idempotency_key: k, amount: '60' }] });
    await svc.giveBack(k, `${k}:return`);
    await db.transaction((tx) => svc.countAgain(k, [`${k}:return`], `${k}:again`, tx));
    expect((await rows(m)).usage).toEqual(['60']);
    const stray = key();
    await db.transaction((tx) => svc.countAgain(stray, [`${k}:return`], `${stray}:again`, tx));
    expect((await db.query('select 1 from billing.entitlement_consumption where idempotency_key = $1', [`${stray}:again`])).rowCount).toBe(0);
    expect((await rows(m)).usage).toEqual(['60']);
  });
});

describe('C3 an over-limit first consume', () => {
  it('101 on an empty period is LIMIT_EXCEEDED with remaining 100 and writes nothing', async () => {
    const m = await member();
    await expect(svc.consume(m, KEY, 101n, key(), now)).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED', extra: { remaining: '100', key: KEY } });
    expect(await rows(m)).toEqual({ usage: [], consumption: [] });
  });
});

describe('C4 today\'s refusals and the replay, kept', () => {
  it('a plan version without the key refuses with remaining 0 and writes nothing', async () => {
    const m = await member('nokey');
    await expect(svc.consume(m, KEY, 1n, key(), now)).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED', extra: { remaining: '0', key: KEY } });
    expect(await rows(m)).toEqual({ usage: [], consumption: [] });
  });

  it.each(['paused', 'past_due', 'cancelled', 'incomplete'] as const)('a %s membership refuses with remaining 0 and writes nothing', async (status) => {
    const m = await member();
    await expect(svc.consume({ ...m, status }, KEY, 1n, key(), now)).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED', extra: { remaining: '0', key: KEY } });
    expect(await rows(m)).toEqual({ usage: [], consumption: [] });
  });

  it('a replay under a consumed key after the membership was paused returns the decision and does not throw', async () => {
    const m = await member();
    const k = key();
    await svc.consume(m, KEY, 60n, k, now);
    const d = await svc.consume({ ...m, status: 'paused' }, KEY, 60n, k, now);
    expect(d).toMatchObject({ remaining: 0n, limit: 100n });
    expect((await rows(m)).usage).toEqual(['60']);
  });

  it('60 then 41 under two keys refuses the second with remaining 40; 40 then passes and used is 100', async () => {
    const m = await member();
    expect((await svc.consume(m, KEY, 60n, key(), now)).remaining).toBe(40n);
    await expect(svc.consume(m, KEY, 41n, key(), now)).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED', extra: { remaining: '40', key: KEY } });
    expect((await svc.consume(m, KEY, 40n, key(), now)).remaining).toBe(0n);
    const r = await rows(m);
    expect(r.usage).toEqual(['100']);
    expect(r.consumption).toHaveLength(2);
  });
});

describe('C5 two orders against one credit (T-2173, TST-MKT-001, TST-ESIM-002)', () => {
  it('two orders at once: one has the credit, and the credit used names that order', async () => {
    const plans = new PlanService(db);
    await plans.ensurePlan('data', 'data');
    await plans.createVersion({ planCode: 'data', price: money(4_900n, 'USD'), termMonths: 10, entitlements: { 'esim.dataGb': { limit: '5', unit: 'gb', period: 'month' } }, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
    await db.query(`insert into addons.catalogue_item (sku, kind, provider, vendor_sku, title, attributes, cost_minor, price_minor, currency, synced_at) values ('esim:airalo:IL-5GB-30D', 'esim', 'airalo', 'IL-5GB-30D', 'Israel 5 GB', '{"dataGb": 5}', 2000, 2500, 'USD', now())`);
    const ledger = new PostgresLedger(db);
    const accounts = new AccountService(db, ledger);
    const orders = new AddonOrderService(db, ledger, accounts, new CreditService(svc), { isOn: async () => true });
    const m = await member('data');
    const memberPartyId = uuidv7();
    await accounts.provisionMember(memberPartyId);
    const order = (k: string) => orders.create({ idempotencyKey: k, memberPartyId, membership: m, sku: 'esim:airalo:IL-5GB-30D' }, now);
    const results = await Promise.allSettled([order('t2173-one'), order('t2173-two')]);

    const written = (await db.query<{ id: string; credit: string }>('select id::text as id, credit_minor::text as credit from addons.addon_order where member_party_id = $1', [memberPartyId])).rows;
    const credited = written.filter((o) => o.credit !== '0');
    expect(credited.map((o) => o.credit)).toEqual(['2500']);
    expect(await rows(m)).toEqual({ usage: ['5'], consumption: [{ idempotency_key: `addon:${credited[0]!.id}`, amount: '5' }] });
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });
});
