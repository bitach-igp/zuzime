// TST-ESIM-001, TST-MKT-001 (T-1832): a charged eSIM order ends fulfilled, or failed and refunded, with one vendor purchase at most.
// Purchases are counted as calls of `EsimPort.order`.
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { BillingSimulator, EsimSimulator, type EsimPort } from '@zuz/ports';
import { CreditService } from '@zuz/api/addons/credit';
import { ADDON_FULFILMENT_UNKNOWN_CASE, ADDON_REFUND_CLOSED_CASE, AddonOrderService, type AddonOrder } from '@zuz/api/addons/orders';
import { EntitlementService, type MembershipRef } from '@zuz/api/billing/entitlements';
import { MembershipService } from '@zuz/api/billing/memberships';
import { PlanService } from '@zuz/api/billing/plans';
import { AccountService } from '@zuz/api/ledger/accounts';
import { PostgresLedger } from '@zuz/api/ledger/post';
import { createTestDatabase, type TestDatabase } from '@zuz/api/test-db';
import { EsimFulfiller } from './fulfil.ts';

const NOW = new Date('2026-11-01T10:00:00Z');
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const later = (ms: number) => new Date(NOW.getTime() + ms);
const SKU = 'esim:airalo:IL-10GB-30D'; // $39.99, $20.00 after the monthly credit
const FAIL = 'esim:airalo:IL-FAIL'; // the simulator refuses it
const ZERO = { bought: 0, refunded: 0, cases: 0, skipped: 0, errors: 0 };

let db: TestDatabase;
let ledger: PostgresLedger;
let accounts: AccountService;
let orders: AddonOrderService;
let entitlements: EntitlementService;
let memberships: MembershipService;
let sim: EsimSimulator;
/** The key of every purchase asked of the vendor. */
let calls: string[];
let answer: EsimPort['order'];
let port: EsimPort;
let fulfiller: EsimFulfiller;
const on = new Set<string>();
const flags = { isOn: async (key: string): Promise<boolean> => on.has(key) };

beforeAll(async () => {
  db = await createTestDatabase();
  ledger = new PostgresLedger(db);
  accounts = new AccountService(db, ledger);
  const plans = new PlanService(db);
  entitlements = new EntitlementService(db, plans);
  memberships = new MembershipService(db, plans, new BillingSimulator());
  orders = new AddonOrderService(db, ledger, accounts, new CreditService(entitlements), flags);
  await plans.ensurePlan('club', 'Club');
  await plans.createVersion({ planCode: 'club', price: money(4_900n, 'USD'), termMonths: 10, entitlements: { 'esim.dataGb': { limit: '5', unit: 'gb', period: 'month' } }, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
  await db.query(`insert into addons.catalogue_item (sku, kind, provider, vendor_sku, title, attributes, cost_minor, price_minor, currency, synced_at) values
    ($1, 'esim', 'airalo', 'IL-10GB-30D', 'Israel 10 GB / 30 days', '{"dataGb": 10}', 3200, 3999, 'USD', now()),
    ($2, 'esim', 'airalo', 'IL-FAIL', 'Israel 10 GB refused', '{"dataGb": 10}', 3200, 3999, 'USD', now()),
    ('esim:holafly:IL-5GB-30D', 'esim', 'holafly', 'IL-5GB-30D', 'Israel 5 GB', '{"dataGb": 5}', 900, 1199, 'USD', now()),
    ('insurance:cover-genius:gadget', 'insurance', 'cover-genius', 'gadget', 'Gadget cover', '{}', 400, 499, 'USD', now()),
    ('concierge:partner:desk', 'concierge', 'partner', 'desk', 'Concierge', '{}', 400, 499, 'USD', now())`, [SKU, FAIL]);
}, 60_000);
afterAll(async () => db.close());

beforeEach(async () => {
  // A run takes every open order of the market: what an earlier test left open is set aside.
  await db.query(`update addons.addon_order set state = 'refunded' where state in ('created', 'charged', 'fulfilling', 'failed')`);
  on.clear();
  for (const f of ['esim.airalo', 'esim.holafly', 'insurance.coverGenius', 'concierge.partner']) on.add(f);
  sim = new EsimSimulator(() => NOW);
  // The simulator numbers its ids from 1: each test's vendor ids must be its own.
  Reflect.set(sim, 'seq', Math.floor(Math.random() * 900_000));
  calls = [];
  answer = (sku, key) => sim.order(sku, key);
  port = {
    listPackages: (c) => sim.listPackages(c),
    getUsage: (i) => sim.getUsage(i),
    topUp: (i, s, k) => sim.topUp(i, s, k),
    order: (sku, key) => {
      calls.push(key);
      return answer(sku, key);
    },
  };
  fulfiller = new EsimFulfiller(db, orders, { provider: 'airalo', port }, flags, 'IL');
});
afterEach(() => vi.restoreAllMocks());

interface Member {
  memberPartyId: string;
  membership?: MembershipRef | undefined;
  wallet: string;
}

async function member(withMembership = false): Promise<Member> {
  const memberPartyId = uuidv7();
  await accounts.provisionMember(memberPartyId);
  const wallet = await accounts.memberAccount(memberPartyId, 'wallet', 'USD');
  const partner = await accounts.systemAccount('partner_settlement', 'USD');
  await ledger.post({ idempotencyKey: `fund:${memberPartyId}`, kind: 'load', postings: [{ accountId: partner, currency: 'USD', amountMinor: 10_000n }, { accountId: wallet, currency: 'USD', amountMinor: -10_000n }] });
  const membership = withMembership ? await memberships.create({ idempotencyKey: `m:${memberPartyId}`, memberPartyId, funderPartyId: uuidv7(), funderEmail: 'f@example.com', planCode: 'club' }, NOW) : undefined;
  return { memberPartyId, membership, wallet };
}

const buy = (m: Member, sku = SKU, extra: { disclosuresAcknowledged?: boolean } = {}, at = NOW, service = orders): Promise<AddonOrder> =>
  service.create({ idempotencyKey: `k-${uuidv7()}`, memberPartyId: m.memberPartyId, membership: m.membership, sku, ...extra }, at);
const charged = async (sku = SKU) => buy(await member(), sku);
const stateOf = async (id: string) => (await orders.get(id))!.state;
const walletOf = async (m: Member) => -(await ledger.balance(m.wallet, 'USD'));
const balanceOf = async (type: 'addon_payable' | 'fee_income') => -(await ledger.balance(await accounts.systemAccount(type, 'USD'), 'USD'));
const journalsOf = async (id: string) => (await db.query<{ k: string }>('select idempotency_key as k from ledger.journal where idempotency_key like $1 order by id', [`addon:${id}:%`])).rows.map((r) => r.k.split(':')[2]);
const eventsOf = async (id: string) => (await db.query<{ to_state: string }>('select to_state from addons.addon_order_event where order_id = $1 order by id', [id])).rows.map((r) => r.to_state);
const casesOf = async (id: string) => (await db.query<{ kind: string; dedupe_key: string; severity: string; payload: Record<string, unknown> }>(`select kind, dedupe_key, severity, payload from ops.case where payload->>'orderId' = $1 order by kind`, [id])).rows;
const markerOf = async (id: string) => (await db.query<{ value: string }>(`select value from ops.workflow_marker where kind = 'addon_purchase_attempt' and subject_id = $1`, [id])).rows.map((r) => r.value);
const close = (partyId: string) => db.query(`insert into identity.user_account (party_id, phone_index, phone_sealed, status, created_at) values ($1, $2, $3, 'closed', $4)`, [partyId, randomBytes(32), randomBytes(16), NOW]);
/** A purchase that never answers, as when the process stops while the vendor is asked. */
function hang(): { asked: Promise<void> } {
  let asked!: () => void;
  const reached = new Promise<void>((r) => (asked = r));
  answer = () => {
    asked();
    return new Promise(() => undefined);
  };
  return { asked: reached };
}

describe('a charged eSIM order is bought once (REQ-ESIM-001)', () => {
  it('a charged order is bought once and ends fulfilled with its iccid, lpa and install link', async () => {
    const o = await charged();
    let whenAsked: { state: string; marker: string[] } | undefined;
    let bought: Awaited<ReturnType<EsimPort['order']>> | undefined;
    answer = async (sku, key) => {
      // The claim is committed before the vendor is asked.
      whenAsked = { state: await stateOf(o.id), marker: await markerOf(o.id) };
      return (bought = await sim.order(sku, key));
    };
    expect(await fulfiller.run(NOW, 100)).toEqual({ ...ZERO, bought: 1 });
    expect(whenAsked).toEqual({ state: 'fulfilling', marker: [expect.any(String)] });
    expect(Math.abs(Date.parse(whenAsked!.marker[0]!) - NOW.getTime())).toBeLessThan(5_000);
    expect(bought!.sku).toBe('IL-10GB-30D');
    const done = (await orders.get(o.id))!;
    expect(done.state).toBe('fulfilled');
    expect(done.fulfilment).toEqual({ iccid: bought!.iccid, lpa: bought!.lpa, installUrl: bought!.installUrl });
    expect(await fulfiller.run(later(HOUR), 100)).toEqual(ZERO);
    expect(calls).toEqual([`addon:${o.id}:0`]);
    expect(await eventsOf(o.id)).toEqual(['created', 'charged', 'fulfilling', 'fulfilled']);
  });

  it('the vendor order id is in ops.external_ref and nowhere else', async () => {
    const o = await charged();
    let vendorId = '';
    answer = async (sku, key) => {
      const x = await sim.order(sku, key);
      vendorId = x.orderId;
      return x;
    };
    await fulfiller.run(NOW, 100);
    expect((await db.query(`select entity_type, entity_id::text as entity_id, provider from ops.external_ref where external_id = $1`, [vendorId])).rows).toEqual([{ entity_type: 'addon_order', entity_id: o.id, provider: 'airalo' }]);
    const elsewhere = [
      ...(await db.query('select * from addons.addon_order where id = $1', [o.id])).rows,
      ...(await db.query('select * from addons.addon_order_event where order_id = $1', [o.id])).rows,
      ...(await db.query('select * from ops.outbox')).rows,
      ...(await db.query('select * from ops.workflow_marker')).rows,
    ];
    expect(JSON.stringify(elsewhere, (_k, v) => (typeof v === 'bigint' ? v.toString() : (v as unknown)))).not.toContain(vendorId);
  });

  it('an order whose vendor id another order holds stays fulfilling and becomes a case', async () => {
    const first = await charged();
    const m = await member();
    const second = await buy(m, SKU, {}, later(1));
    let vendorId = '';
    answer = async (sku, key) => {
      const x = await sim.order(sku, key);
      vendorId ||= x.orderId;
      return { ...x, orderId: vendorId };
    };
    expect(await fulfiller.run(later(MINUTE), 100)).toEqual({ ...ZERO, bought: 1, errors: 1 });
    expect(await orders.get(second.id)).toMatchObject({ state: 'fulfilling' });
    expect((await orders.get(second.id))!.fulfilment).toBeUndefined();
    expect((await db.query<{ entity_id: string }>(`select entity_id::text as entity_id from ops.external_ref where external_id = $1`, [vendorId])).rows).toEqual([{ entity_id: first.id }]);
    expect(await fulfiller.run(later(HOUR), 100)).toEqual({ ...ZERO, cases: 1 });
    expect((await casesOf(second.id)).map((c) => c.kind)).toEqual([ADDON_FULFILMENT_UNKNOWN_CASE]);
    expect(await journalsOf(second.id)).toEqual(['charge']);
    expect(await walletOf(m)).toBe(6_001n);
    expect(calls).toHaveLength(2);
  });

  it('an order left in created with its charge posted is bought once and charged once', async () => {
    const m = await member();
    const stop = vi.spyOn(orders, 'transition').mockRejectedValueOnce(new Error('stopped after the journal'));
    await expect(buy(m)).rejects.toThrow('stopped');
    stop.mockRestore();
    const o = (await db.query<{ id: string; state: string }>('select id::text as id, state from addons.addon_order where member_party_id = $1', [m.memberPartyId])).rows[0]!;
    expect(o.state).toBe('created');
    const charge = vi.spyOn(orders, 'charge');
    on.delete('esim.airalo'); // the move to charged posts nothing, whatever the flag
    expect(await fulfiller.run(NOW, 100)).toEqual({ ...ZERO, skipped: 1 });
    expect(await stateOf(o.id)).toBe('charged');
    on.add('esim.airalo');
    expect(await fulfiller.run(NOW, 100)).toEqual({ ...ZERO, bought: 1 });
    expect(charge).not.toHaveBeenCalled();
    expect(await journalsOf(o.id)).toEqual(['charge']);
    expect((await orders.get(o.id))!.chargeJournalId).toBeTruthy();
    expect(await walletOf(m)).toBe(6_001n);
    expect(calls).toEqual([`addon:${o.id}:0`]);
  });

  it('a created order with no charge is not read', async () => {
    const m = await member();
    const stop = vi.spyOn(orders, 'charge').mockRejectedValueOnce(new Error('stopped before the charge'));
    await expect(buy(m)).rejects.toThrow('stopped');
    stop.mockRestore();
    expect(await fulfiller.run(later(48 * HOUR), 100)).toEqual(ZERO);
    expect((await db.query<{ state: string }>('select state from addons.addon_order where member_party_id = $1', [m.memberPartyId])).rows).toEqual([{ state: 'created' }]);
    expect(await walletOf(m)).toBe(10_000n);
    expect(calls).toEqual([]);
  });
});

describe('a refused purchase is refunded (REQ-MKT-001, SEQ-10)', () => {
  it('a refused purchase is failed, refunded to the cent and its credit restored', async () => {
    const m = await member(true);
    const [payable, fee] = [await balanceOf('addon_payable'), await balanceOf('fee_income')];
    const o = await buy(m, FAIL);
    expect(o.price).toEqual(money(2_000n, 'USD'));
    expect(await walletOf(m)).toBe(8_000n);
    expect(await fulfiller.run(NOW, 100)).toEqual({ ...ZERO, refunded: 1 });
    expect(await orders.get(o.id)).toMatchObject({ state: 'refunded', failureCode: 'PROVIDER_UNAVAILABLE' });
    expect(await journalsOf(o.id)).toEqual(['charge', 'refund']);
    expect(await walletOf(m)).toBe(10_000n);
    expect([await balanceOf('addon_payable'), await balanceOf('fee_income')]).toEqual([payable, fee]);
    expect((await entitlements.can(m.membership!, 'esim.dataGb', 1n, NOW)).remaining).toBe(5n);
    expect(await eventsOf(o.id)).toEqual(['created', 'charged', 'fulfilling', 'failed', 'refunded']);
    expect(await fulfiller.run(NOW, 100)).toEqual(ZERO);
    expect(calls).toHaveLength(1);
  });

  it.each(['before the reversal', 'after the reversal'] as const)('a run that died between failed and refunded is finished by the next run, one reversal: %s', async (when) => {
    const m = await member(true);
    const o = await buy(m, FAIL);
    const transition = orders.transition.bind(orders);
    if (when === 'before the reversal') vi.spyOn(orders, 'refund').mockRejectedValueOnce(new Error('stopped'));
    else
      vi.spyOn(orders, 'transition').mockImplementation(async (id, to, at, extra) => {
        if (to === 'refunded') throw new Error('stopped');
        return transition(id, to, at, extra);
      });
    expect(await fulfiller.run(NOW, 100)).toEqual({ ...ZERO, errors: 1 });
    expect(await stateOf(o.id)).toBe('failed');
    vi.restoreAllMocks();
    on.delete('esim.airalo');
    expect(await fulfiller.run(NOW, 100)).toEqual({ ...ZERO, refunded: 1 });
    expect(await journalsOf(o.id)).toEqual(['charge', 'refund']);
    expect(await walletOf(m)).toBe(10_000n);
    expect((await entitlements.can(m.membership!, 'esim.dataGb', 1n, NOW)).remaining).toBe(5n);
    expect(calls).toHaveLength(1);
  });

  it('a refund to a closed account posts nothing and opens one case', async () => {
    const m = await member(true);
    const o = await buy(m, FAIL);
    await close(m.memberPartyId);
    expect(await fulfiller.run(NOW, 100)).toEqual({ ...ZERO, cases: 1 });
    expect(await fulfiller.run(later(HOUR), 100)).toEqual({ ...ZERO, skipped: 1 });
    expect(await stateOf(o.id)).toBe('failed');
    expect(await journalsOf(o.id)).toEqual(['charge']);
    expect(await walletOf(m)).toBe(8_000n);
    expect((await entitlements.can(m.membership!, 'esim.dataGb', 1n, NOW)).remaining).toBe(0n);
    expect(await casesOf(o.id)).toEqual([{ kind: ADDON_REFUND_CLOSED_CASE, dedupe_key: `addon_refund_closed:${o.id}`, severity: 'high', payload: { orderId: o.id, provider: 'airalo' } }]);
    expect(calls).toHaveLength(1);
  });
});

describe('an unknown outcome buys nothing more and refunds nothing', () => {
  it('an unknown outcome opens one case, buys nothing more over five runs and refunds nothing', async () => {
    const m = await member();
    const o = await buy(m);
    sim.loseNextAnswer();
    expect(await fulfiller.run(NOW, 100)).toEqual({ ...ZERO, cases: 1 });
    for (let i = 1; i <= 4; i += 1) expect(await fulfiller.run(later(i * HOUR), 100)).toEqual({ ...ZERO, skipped: 1 });
    expect(calls).toEqual([`addon:${o.id}:0`]);
    expect(await stateOf(o.id)).toBe('fulfilling');
    expect(await journalsOf(o.id)).toEqual(['charge']);
    expect(await walletOf(m)).toBe(6_001n);
    const cases = await casesOf(o.id);
    expect(cases).toEqual([{ kind: ADDON_FULFILMENT_UNKNOWN_CASE, dedupe_key: `addon_fulfilment_unknown:${o.id}`, severity: 'high', payload: { orderId: o.id, provider: 'airalo', vendorSku: 'IL-10GB-30D', attemptedAt: (await markerOf(o.id))[0] } }]);
  });

  it('a purchase that ends in any other error is unknown', async () => {
    const o = await charged();
    answer = async () => {
      throw new Error('socket hang up');
    };
    expect(await fulfiller.run(NOW, 100)).toEqual({ ...ZERO, cases: 1 });
    expect(await stateOf(o.id)).toBe('fulfilling');
    expect(await journalsOf(o.id)).toEqual(['charge']);
  });

  it('a run that died after the claim is never bought again and becomes a case after 10 minutes', async () => {
    const o = await charged();
    const { asked } = hang();
    void fulfiller.run(NOW, 100);
    await asked;
    const at = Date.parse((await markerOf(o.id))[0]!);
    // A younger claim is a purchase in flight.
    expect(await fulfiller.run(new Date(at + 10 * MINUTE), 100)).toEqual({ ...ZERO, skipped: 1 });
    expect(await casesOf(o.id)).toEqual([]);
    expect(await fulfiller.run(new Date(at + 10 * MINUTE + 1), 100)).toEqual({ ...ZERO, cases: 1 });
    expect(await fulfiller.run(later(48 * HOUR), 100)).toEqual({ ...ZERO, skipped: 1 });
    expect(await casesOf(o.id)).toHaveLength(1);
    expect(await stateOf(o.id)).toBe('fulfilling');
    expect(await journalsOf(o.id)).toEqual(['charge']);
    expect(calls).toHaveLength(1);
  });

  it('a claim made late in a long run carries the time it was made', async () => {
    const o = await charged();
    let elapsed = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
    const item = orders.catalogueItem.bind(orders);
    vi.spyOn(orders, 'catalogueItem').mockImplementation(async (sku) => {
      elapsed += 20 * MINUTE;
      return item(sku);
    });
    await fulfiller.run(NOW, 100);
    expect(await markerOf(o.id)).toEqual([later(20 * MINUTE).toISOString()]);
  });

  it('orders that wait on staff do not hold back a newer one', async () => {
    const waiting = await charged();
    sim.loseNextAnswer();
    await fulfiller.run(NOW, 1);
    const fresh = await buy(await member(), SKU, {}, later(MINUTE));
    expect(await fulfiller.run(later(2 * MINUTE), 1)).toEqual({ ...ZERO, bought: 1 });
    expect(await stateOf(fresh.id)).toBe('fulfilled');
    expect(await stateOf(waiting.id)).toBe('fulfilling');
  });
});

describe('what is never bought is refunded', () => {
  it('with the flag off nothing is bought, refunds still finish', async () => {
    const [fresh, failed, two, stale] = [await member(), await member(), await member(), await member()];
    const waiting = await buy(fresh);
    const broken = await buy(failed);
    await orders.transition(broken.id, 'failed', NOW, { failureCode: 'PROVIDER_UNAVAILABLE' });
    const double = await buy(two);
    await db.query('update addons.addon_order set quantity = 2 where id = $1', [double.id]);
    const died = await buy(stale);
    await orders.transition(died.id, 'fulfilling', NOW);
    await db.query(`insert into ops.workflow_marker (kind, subject_id, value) values ('addon_purchase_attempt', $1, $2)`, [died.id, NOW.toISOString()]);
    on.delete('esim.airalo');
    expect(await fulfiller.run(later(HOUR), 100)).toEqual({ ...ZERO, refunded: 2, cases: 1, skipped: 1 });
    expect([await stateOf(waiting.id), await stateOf(broken.id), await stateOf(double.id), await stateOf(died.id)]).toEqual(['charged', 'refunded', 'refunded', 'fulfilling']);
    expect([await walletOf(failed), await walletOf(two)]).toEqual([10_000n, 10_000n]);
    expect(calls).toEqual([]);
  });

  it('a flag that cannot be read buys nothing, and a refund still finishes', async () => {
    const waiting = await charged();
    const m = await member();
    const broken = await buy(m);
    await orders.transition(broken.id, 'failed', NOW, { failureCode: 'PROVIDER_UNAVAILABLE' });
    vi.spyOn(flags, 'isOn').mockRejectedValue(new Error('flags unavailable'));
    expect(await fulfiller.run(NOW, 100)).toEqual({ ...ZERO, refunded: 1, errors: 1 });
    expect(await stateOf(waiting.id)).toBe('charged');
    expect(await walletOf(m)).toBe(10_000n);
    expect(calls).toEqual([]);
  });

  it('an order of two is refunded and never bought', async () => {
    const m = await member();
    const o = await buy(m);
    await db.query('update addons.addon_order set quantity = 2 where id = $1', [o.id]);
    expect(await fulfiller.run(NOW, 100)).toEqual({ ...ZERO, refunded: 1 });
    expect(await orders.get(o.id)).toMatchObject({ state: 'refunded', failureCode: 'ESIM_QUANTITY' });
    expect(await walletOf(m)).toBe(10_000n);
    expect(await markerOf(o.id)).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('a charged order 24 hours old with no claim is refunded', async () => {
    const m = await member();
    const o = await buy(m);
    on.delete('esim.airalo');
    expect(await fulfiller.run(later(24 * HOUR), 100)).toEqual({ ...ZERO, skipped: 1 });
    on.add('esim.airalo');
    expect(await fulfiller.run(later(24 * HOUR + 1), 100)).toEqual({ ...ZERO, refunded: 1 });
    expect(await orders.get(o.id)).toMatchObject({ state: 'refunded', failureCode: 'ESIM_NOT_BOUGHT_IN_TIME' });
    expect(await walletOf(m)).toBe(10_000n);
    expect(calls).toEqual([]);
  });

  it("another market's order, an insurance order and another provider's order are not bought", async () => {
    const us = await buy(await member(), SKU, {}, NOW, new AddonOrderService(db, ledger, accounts, new CreditService(entitlements), flags, 'US'));
    const insurance = await buy(await member(), 'insurance:cover-genius:gadget', { disclosuresAcknowledged: true });
    const concierge = await buy(await member(), 'concierge:partner:desk');
    const m = await member();
    const other = await buy(m, 'esim:holafly:IL-5GB-30D');
    expect(await fulfiller.run(NOW, 100)).toEqual({ ...ZERO, refunded: 1 });
    expect([await stateOf(us.id), await stateOf(insurance.id), await stateOf(concierge.id)]).toEqual(['charged', 'charged', 'charged']);
    expect(await orders.get(other.id)).toMatchObject({ state: 'refunded', failureCode: 'ESIM_PROVIDER_NOT_BOUND' });
    expect(await walletOf(m)).toBe(10_000n);
    expect(calls).toEqual([]);
  });

  it('an order another run has claimed is not failed by a run that read it charged', async () => {
    const o = await charged();
    const transition = orders.transition.bind(orders);
    let claimed = false;
    vi.spyOn(orders, 'transition').mockImplementation(async (id, to, at, extra) => {
      if (to === 'failed' && !claimed) {
        claimed = true;
        await transition(id, 'fulfilling', at);
      }
      return transition(id, to, at, extra);
    });
    expect(await fulfiller.run(later(25 * HOUR), 100)).toEqual({ ...ZERO, skipped: 1 });
    expect(await stateOf(o.id)).toBe('fulfilling');
    expect(await journalsOf(o.id)).toEqual(['charge']);
  });
});

describe('a run keeps going and says nothing about the eSIM', () => {
  it('one failing order does not stop the next', async () => {
    const first = await charged();
    const second = await buy(await member(), SKU, {}, later(1));
    const transition = orders.transition.bind(orders);
    vi.spyOn(orders, 'transition').mockImplementation(async (id, to, at, extra) => {
      if (id === first.id) throw new Error('database down');
      return transition(id, to, at, extra);
    });
    expect(await fulfiller.run(later(MINUTE), 100)).toEqual({ ...ZERO, bought: 1, errors: 1 });
    expect([await stateOf(first.id), await stateOf(second.id)]).toEqual(['charged', 'fulfilled']);
    expect(calls).toEqual([`addon:${second.id}:0`]);
  });

  it('no log line carries an iccid or an activation code', async () => {
    const said: string[] = [];
    const keep = (...args: unknown[]) => void said.push(args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, level).mockImplementation(keep);
    for (const stream of [process.stdout, process.stderr]) vi.spyOn(stream, 'write').mockImplementation((chunk: unknown) => (keep(String(chunk)), true));
    const secrets: string[] = [];
    answer = async (sku, key) => {
      const x = await sim.order(sku, key);
      secrets.push(x.iccid, x.lpa, x.installUrl);
      return x;
    };
    await charged();
    const lost = await buy(await member(), SKU, {}, later(1));
    const transition = orders.transition.bind(orders);
    vi.spyOn(orders, 'transition').mockImplementation(async (id, to, at, extra) => {
      if (id === lost.id && to === 'fulfilled') throw new Error(`could not store ${JSON.stringify(extra?.fulfilment)}`);
      return transition(id, to, at, extra);
    });
    const report = await fulfiller.run(later(MINUTE), 100);
    const afterwards = await fulfiller.run(later(HOUR), 100);
    vi.restoreAllMocks();
    expect(report).toEqual({ ...ZERO, bought: 1, errors: 1 });
    expect(afterwards).toEqual({ ...ZERO, cases: 1 });
    expect(secrets).toHaveLength(6);
    const written = [...said, JSON.stringify([report, afterwards]), JSON.stringify((await db.query('select payload from ops.case')).rows)].join('\n');
    for (const s of secrets) expect(written).not.toContain(s);
  });
});
