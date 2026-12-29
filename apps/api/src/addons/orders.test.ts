// TST-MKT-001: all add-ons follow the addon_order lifecycle and post cost, price and commission.
// Given a $25 eSIM with $20 cost: addon_payable $20 and fee_income $5.
// TST-ESIM-002: the monthly data credit applies automatically at checkout. Given a 5 GB credit,
// when buying 5 GB, the price is $0.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { DomainError, money, roundUpTo99, uuidv7, type Money } from '@zuz/domain';
import { BillingSimulator, SIM_OTP_CODE, SimPasskeyDevice } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { dispatch } from '../server.ts';
import { EntitlementService, type MembershipRef } from '../billing/entitlements.ts';
import { MembershipService } from '../billing/memberships.ts';
import { PlanService } from '../billing/plans.ts';
import { AccountService } from '../ledger/accounts.ts';
import { PostgresLedger } from '../ledger/post.ts';
import { isPgError } from '../db.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { CreditService } from './credit.ts';
import { ADDON_REFUND_CLOSED_CASE, AddonOrderService } from './orders.ts';
import { applyRule, pickRule, type PriceRule } from './pricing.ts';

let db: TestDatabase;
let ledger: PostgresLedger;
let accounts: AccountService;
let orders: AddonOrderService;
let memberships: MembershipService;
let entitlements: EntitlementService;
/** The add-on flags that are on; a test that switches one puts it back. */
const on = new Set(['esim.airalo', 'insurance.coverGenius']);
const flags = { isOn: async (key: string): Promise<boolean> => on.has(key) };
const now = new Date('2026-11-01T10:00:00Z');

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
    ('esim:airalo:IL-5GB-30D', 'esim', 'airalo', 'IL-5GB-30D', 'Israel 5 GB / 30 days', '{"dataGb": 5, "days": 30, "country": "IL"}', 2000, 2500, 'USD', now()),
    ('esim:airalo:IL-10GB-30D', 'esim', 'airalo', 'IL-10GB-30D', 'Israel 10 GB / 30 days', '{"dataGb": 10, "days": 30, "country": "IL"}', 3200, 3999, 'USD', now()),
    ('insurance:cover-genius:gadget', 'insurance', 'cover-genius', 'gadget', 'Gadget cover 30 days', '{}', 400, 499, 'USD', now())`);
}, 60_000);
afterAll(async () => db.close());

async function member(withMembership = true, fundMinor = 10_000n) {
  const memberPartyId = uuidv7();
  await accounts.provisionMember(memberPartyId);
  // Fund the wallet (default $100) so charges clear.
  const wallet = await accounts.memberAccount(memberPartyId, 'wallet', 'USD');
  const partner = await accounts.systemAccount('partner_settlement', 'USD');
  if (fundMinor > 0n) await ledger.post({ idempotencyKey: `fund:${memberPartyId}`, kind: 'load', postings: [{ accountId: partner, currency: 'USD', amountMinor: fundMinor }, { accountId: wallet, currency: 'USD', amountMinor: -fundMinor }] });
  const membership = withMembership ? await memberships.create({ idempotencyKey: `m:${memberPartyId}`, memberPartyId, funderPartyId: uuidv7(), funderEmail: 'f@example.com', planCode: 'club' }, now) : undefined;
  return { memberPartyId, membership, wallet };
}

const balance = async (type: 'addon_payable' | 'fee_income') => -(await ledger.balance(await accounts.systemAccount(type, 'USD'), 'USD'));

describe('price rules (REQ-MKT-002)', () => {
  const rule: PriceRule = { id: 'r1', kind: 'esim', provider: 'airalo', skuPattern: /^IL-/, marginBps: 2_500n, floor: money(999n, 'USD'), roundTo99: true, priority: 10 };
  it('price = max(floor, cost × (1 + margin)) rounded up to .99', () => {
    expect(applyRule(money(2000n, 'USD'), rule)).toEqual(money(2599n, 'USD')); // $20 + 25% = $25 → $25.99
    expect(applyRule(money(100n, 'USD'), rule)).toEqual(money(999n, 'USD')); // floor
    expect(applyRule(money(2000n, 'USD'), { ...rule, roundTo99: false })).toEqual(money(2500n, 'USD'));
    expect(roundUpTo99(2500n)).toBe(2599n);
    expect(roundUpTo99(2599n)).toBe(2599n);
    expect(roundUpTo99(1n)).toBe(99n);
  });
  it('the lowest-priority matching rule wins', () => {
    const general = { ...rule, id: 'g', skuPattern: /.*/, priority: 100, marginBps: 1_000n };
    expect(pickRule([general, rule], 'esim', 'airalo', 'IL-5GB-30D')?.id).toBe('r1');
    expect(pickRule([general, rule], 'esim', 'airalo', 'US-5GB-30D')?.id).toBe('g');
    expect(pickRule([general, rule], 'esim', 'holafly', 'IL-5GB-30D')).toBeUndefined();
  });
});

describe('addon_order lifecycle (REQ-MKT-001)', () => {
  it('a $25 eSIM with $20 cost posts addon_payable $20 and fee_income $5 (TST-MKT-001)', async () => {
    const { memberPartyId, wallet } = await member(false);
    const payableBefore = await balance('addon_payable');
    const feeBefore = await balance('fee_income');
    const o = await orders.create({ idempotencyKey: 'o-1', memberPartyId, sku: 'esim:airalo:IL-5GB-30D' }, now);
    expect(o).toMatchObject({ state: 'charged', cost: money(2000n, 'USD'), price: money(2500n, 'USD'), credit: money(0n, 'USD') });
    expect((await balance('addon_payable')) - payableBefore).toBe(2000n);
    expect((await balance('fee_income')) - feeBefore).toBe(500n);
    expect(-(await ledger.balance(wallet, 'USD'))).toBe(7_500n);
    const again = await orders.create({ idempotencyKey: 'o-1', memberPartyId, sku: 'esim:airalo:IL-5GB-30D' }, now);
    expect(again.id).toBe(o.id);
    expect((await db.query(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, [`addon:${o.id}:charge`])).rows[0]).toEqual({ n: 1 });
  });

  it('with a 5 GB credit, buying 5 GB costs $0 and the club absorbs the cost (TST-ESIM-002)', async () => {
    const { memberPartyId, membership, wallet } = await member();
    const feeBefore = await balance('fee_income');
    const o = await orders.create({ idempotencyKey: 'o-2', memberPartyId, membership, sku: 'esim:airalo:IL-5GB-30D' }, now);
    expect(o).toMatchObject({ state: 'charged', listPrice: money(2500n, 'USD'), credit: money(2500n, 'USD'), price: money(0n, 'USD') });
    expect(-(await ledger.balance(wallet, 'USD'))).toBe(10_000n);
    expect((await balance('fee_income')) - feeBefore).toBe(-2000n); // subsidy: fee_income debited by the cost
    expect((await entitlements.can(membership!, 'esim.dataGb', 1n, now)).remaining).toBe(0n);
    // A second 5 GB this month is charged in full.
    const o2 = await orders.create({ idempotencyKey: 'o-3', memberPartyId, membership, sku: 'esim:airalo:IL-5GB-30D' }, now);
    expect(o2.price).toEqual(money(2500n, 'USD'));
  });

  it('a 10 GB purchase with a 5 GB credit is half price', async () => {
    const { memberPartyId, membership } = await member();
    const o = await orders.create({ idempotencyKey: 'o-4', memberPartyId, membership, sku: 'esim:airalo:IL-10GB-30D' }, now);
    expect(o).toMatchObject({ listPrice: money(3999n, 'USD'), credit: money(1999n, 'USD'), price: money(2000n, 'USD') });
  });

  it('fulfilment states and a failure refund to source with the credit restored (SEQ-10 compensation)', async () => {
    const { memberPartyId, membership, wallet } = await member();
    const o = await orders.create({ idempotencyKey: 'o-5', memberPartyId, membership, sku: 'esim:airalo:IL-10GB-30D' }, now);
    await orders.transition(o.id, 'fulfilling', now);
    await expect(orders.transition(o.id, 'charged', now)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    const failed = await orders.transition(o.id, 'failed', now, { failureCode: 'PROVIDER_UNAVAILABLE' });
    expect(failed.failureCode).toBe('PROVIDER_UNAVAILABLE');
    const refunded = await orders.refund(o.id, now, 'vendor outage');
    expect(refunded.state).toBe('refunded');
    expect(refunded.refundJournalId).toBeTruthy();
    expect(-(await ledger.balance(wallet, 'USD'))).toBe(10_000n);
    expect((await entitlements.can(membership!, 'esim.dataGb', 5n, now)).remaining).toBe(5n);
    await expect(orders.refund(o.id, now, 'twice')).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    const events = await db.query<{ to_state: string }>('select to_state from addons.addon_order_event where order_id = $1 order by id', [o.id]);
    expect(events.rows.map((e) => e.to_state)).toEqual(['created', 'charged', 'fulfilling', 'failed', 'refunded']);
  });

  it('insurance needs acknowledged disclosures before payment (REQ-INSR-001) and unknown SKUs are 404', async () => {
    const { memberPartyId } = await member(false);
    await expect(orders.create({ idempotencyKey: 'o-6', memberPartyId, sku: 'insurance:cover-genius:gadget' }, now)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    const o = await orders.create({ idempotencyKey: 'o-7', memberPartyId, sku: 'insurance:cover-genius:gadget', disclosuresAcknowledged: true }, now);
    expect(o.state).toBe('charged');
    await expect(orders.create({ idempotencyKey: 'o-8', memberPartyId, sku: 'nope' }, now)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('records the market of the API that placed the order; the database refuses an order without one (T-0027)', async () => {
    const { memberPartyId } = await member(false);
    const us = await new AddonOrderService(db, ledger, accounts, new CreditService(entitlements), flags, 'US').create({ idempotencyKey: 'o-market-us', memberPartyId, sku: 'esim:airalo:IL-5GB-30D' }, now);
    const il = await orders.create({ idempotencyKey: 'o-market-il', memberPartyId, sku: 'esim:airalo:IL-5GB-30D' }, now);
    const r = await db.query<{ id: string; market: string }>('select id, market from addons.addon_order where id = any($1)', [[us.id, il.id]]);
    expect(Object.fromEntries(r.rows.map((x) => [x.id, x.market]))).toEqual({ [us.id]: 'US', [il.id]: 'IL' });
    const err = await db
      .query(`insert into addons.addon_order (id, idempotency_key, member_party_id, sku, kind, provider, state, cost_minor, price_minor, list_price_minor, currency) values ($1, 'o-market-none', $2, 'esim:airalo:IL-5GB-30D', 'esim', 'airalo', 'created', 2000, 2500, 2500, 'USD')`, [uuidv7(), memberPartyId])
      .catch((e: unknown) => e);
    expect(isPgError(err, '23514')).toBe(true);
  });
});

describe('a funds check, a validated quantity and a request-bound key (T-0542, F12)', () => {
  const sku = 'esim:airalo:IL-5GB-30D';
  const orderRows = async (memberPartyId: string) => (await db.query<{ n: number }>(`select count(*)::int as n from addons.addon_order where member_party_id = $1`, [memberPartyId])).rows[0]!.n;
  const chargeJournals = async () => (await db.query<{ n: number }>(`select count(*)::int as n from ledger.journal where idempotency_key like 'addon:%:charge'`)).rows[0]!.n;

  it('an empty wallet cannot order an eSIM: INSUFFICIENT_FUNDS, no order, no charge, no credit consumed', async () => {
    const { memberPartyId, membership, wallet } = await member(true, 0n);
    const journalsBefore = await chargeJournals();
    // 10 GB with a 5 GB credit still costs money: the check is on the price after credit.
    await expect(orders.create({ idempotencyKey: 'f-1-empty', memberPartyId, membership, sku: 'esim:airalo:IL-10GB-30D' }, now)).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
    expect(await orderRows(memberPartyId)).toBe(0);
    expect(await chargeJournals()).toBe(journalsBefore);
    expect(-(await ledger.balance(wallet, 'USD'))).toBe(0n);
    expect((await entitlements.can(membership!, 'esim.dataGb', 1n, now)).remaining).toBe(5n); // the credit was not spent
  });

  it('a wallet short by one cent is refused; exactly the price is enough; a fully credited order needs no funds', async () => {
    const short = await member(false, 2_499n);
    await expect(orders.create({ idempotencyKey: 'f-2-short', memberPartyId: short.memberPartyId, sku }, now)).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
    const exact = await member(false, 2_500n);
    expect(await orders.create({ idempotencyKey: 'f-2-exact', memberPartyId: exact.memberPartyId, sku }, now)).toMatchObject({ state: 'charged' });
    expect(-(await ledger.balance(exact.wallet, 'USD'))).toBe(0n);
    const credited = await member(true, 0n);
    expect(await orders.create({ idempotencyKey: 'f-2-free', memberPartyId: credited.memberPartyId, membership: credited.membership, sku }, now)).toMatchObject({ state: 'charged', price: money(0n, 'USD') });
  });

  it('the quantity is an integer from 1 to 10: 1.5, 0, -1, 11, NaN and a string are VALIDATION_FAILED, not a 500, and leave nothing behind', async () => {
    const { memberPartyId } = await member(false);
    for (const [i, quantity] of [1.5, 0, -1, 11, Number.NaN, '2' as unknown as number].entries()) {
      await expect(orders.create({ idempotencyKey: `f-3-q-${i}`, memberPartyId, sku, quantity }, now)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    }
    expect(await orderRows(memberPartyId)).toBe(0);
    expect(await orders.create({ idempotencyKey: 'f-3-ten', memberPartyId, sku, quantity: 1 }, now)).toMatchObject({ state: 'charged' });
  });

  it('a key finds its order only for the same member, sku and quantity; anything else is IDEMPOTENCY_CONFLICT', async () => {
    const sku = 'insurance:cover-genius:gadget'; // a kind that may be ordered more than once in one order
    const disclosuresAcknowledged = true;
    const a = await member(false);
    const b = await member(false);
    const first = await orders.create({ idempotencyKey: 'f-4-key', memberPartyId: a.memberPartyId, sku, quantity: 2, disclosuresAcknowledged }, now);
    expect((await orders.create({ idempotencyKey: 'f-4-key', memberPartyId: a.memberPartyId, sku, quantity: 2 }, now)).id).toBe(first.id);
    await expect(orders.create({ idempotencyKey: 'f-4-key', memberPartyId: b.memberPartyId, sku, quantity: 2 }, now)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    await expect(orders.create({ idempotencyKey: 'f-4-key', memberPartyId: a.memberPartyId, sku: 'esim:airalo:IL-10GB-30D', quantity: 2 }, now)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    await expect(orders.create({ idempotencyKey: 'f-4-key', memberPartyId: a.memberPartyId, sku, quantity: 1 }, now)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    // The other member got nothing and was charged nothing.
    expect(await orderRows(b.memberPartyId)).toBe(0);
    expect(-(await ledger.balance(b.wallet, 'USD'))).toBe(10_000n);
  });
});

describe('replays, races and a re-checked charge (T-0548, follow-up of T-0542)', () => {
  const sku = 'esim:airalo:IL-5GB-30D';
  const chargeJournal = async (id: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, [`addon:${id}:charge`])).rows[0]!.n;

  it('an order left in created by a crash is charged when its key is replayed, once', async () => {
    const { memberPartyId } = await member(false, 10_000n);
    const crash = vi.spyOn(orders, 'charge').mockRejectedValueOnce(new Error('crashed before the charge'));
    await expect(orders.create({ idempotencyKey: 'r-1-crash', memberPartyId, sku }, now)).rejects.toThrow('crashed');
    crash.mockRestore();
    const stuck = (await orders.byKey('r-1-crash'))!;
    expect(stuck.state).toBe('created');
    expect(await chargeJournal(stuck.id)).toBe(0);
    const replay = await orders.create({ idempotencyKey: 'r-1-crash', memberPartyId, sku }, now);
    expect(replay).toMatchObject({ id: stuck.id, state: 'charged' });
    expect(await chargeJournal(stuck.id)).toBe(1);
    expect((await orders.create({ idempotencyKey: 'r-1-crash', memberPartyId, sku }, now)).state).toBe('charged');
    expect(await chargeJournal(stuck.id)).toBe(1);
  });

  it('funds that drained between create and charge are re-checked: the charge is refused, nothing posts and the order ends refunded (T-2012)', async () => {
    const { memberPartyId, wallet } = await member(false, 2_500n);
    const crash = vi.spyOn(orders, 'charge').mockRejectedValueOnce(new Error('crashed before the charge'));
    await expect(orders.create({ idempotencyKey: 'r-2-drain', memberPartyId, sku }, now)).rejects.toThrow('crashed');
    crash.mockRestore();
    const stuck = (await orders.byKey('r-2-drain'))!;
    // Another purchase spends the wallet.
    const partner = await accounts.systemAccount('partner_settlement', 'USD');
    await ledger.post({ idempotencyKey: 'r-2-spend', kind: 'p2p', postings: [{ accountId: wallet, currency: 'USD', amountMinor: 2_500n }, { accountId: partner, currency: 'USD', amountMinor: -2_500n }] });
    await expect(orders.create({ idempotencyKey: 'r-2-drain', memberPartyId, sku }, now)).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
    expect(await orders.get(stuck.id)).toMatchObject({ state: 'refunded', failureCode: 'INSUFFICIENT_FUNDS' });
    expect(await chargeJournal(stuck.id)).toBe(0);
  });

  it('two creates racing on one key: the loser, finding the unique key taken, returns the winner\'s order and never makes a second', async () => {
    const { memberPartyId } = await member(false, 10_000n);
    const first = await orders.create({ idempotencyKey: 'r-3-race', memberPartyId, sku }, now);
    // The loser did not see the winner's row on its first read.
    const real = orders.byKey.bind(orders);
    const seen = vi.spyOn(orders, 'byKey').mockImplementationOnce(async () => undefined).mockImplementation(real);
    const second = await orders.create({ idempotencyKey: 'r-3-race', memberPartyId, sku }, now);
    seen.mockRestore();
    expect(second.id).toBe(first.id);
    expect((await db.query(`select 1 from addons.addon_order where idempotency_key = 'r-3-race'`)).rows).toHaveLength(1);
    expect(await chargeJournal(first.id)).toBe(1);
  });

  it('a charge that posted but never moved the order is finished on replay, even though the wallet no longer holds the price', async () => {
    const { memberPartyId } = await member(false, 2_500n);
    const crash = vi.spyOn(orders, 'transition').mockRejectedValueOnce(new Error('crashed after the journal'));
    await expect(orders.create({ idempotencyKey: 'r-6-paid', memberPartyId, sku }, now)).rejects.toThrow('crashed');
    crash.mockRestore();
    const stuck = (await orders.byKey('r-6-paid'))!;
    expect(stuck.state).toBe('created');
    expect(await chargeJournal(stuck.id)).toBe(1);
    expect((await accounts.purses(memberPartyId)).find((p) => p.currency === 'USD')!.available.minor).toBe(0n); // the price has left the wallet already
    const replay = await orders.create({ idempotencyKey: 'r-6-paid', memberPartyId, sku }, now);
    expect(replay).toMatchObject({ id: stuck.id, state: 'charged' });
    expect(await chargeJournal(stuck.id)).toBe(1);
  });

  it('two callers charging one created order both end on the charged order, with one journal', async () => {
    const { memberPartyId } = await member(false, 10_000n);
    const crash = vi.spyOn(orders, 'charge').mockRejectedValueOnce(new Error('crashed before the charge'));
    await expect(orders.create({ idempotencyKey: 'r-7-two', memberPartyId, sku }, now)).rejects.toThrow('crashed');
    crash.mockRestore();
    const stuck = (await orders.byKey('r-7-two'))!;
    const [a, b] = await Promise.all([orders.charge(stuck.id, now), orders.charge(stuck.id, now)]);
    expect([a.state, b.state]).toEqual(['charged', 'charged']);
    expect(await chargeJournal(stuck.id)).toBe(1);
  });

  it('a replay does not spend the credit again', async () => {
    const { memberPartyId, membership } = await member(true, 10_000n);
    const crash = vi.spyOn(orders, 'charge').mockRejectedValueOnce(new Error('crashed before the charge'));
    await expect(orders.create({ idempotencyKey: 'r-8-credit', memberPartyId, membership, sku: 'esim:airalo:IL-10GB-30D' }, now)).rejects.toThrow('crashed');
    crash.mockRestore();
    const afterCreate = (await entitlements.can(membership!, 'esim.dataGb', 1n, now)).remaining;
    await orders.create({ idempotencyKey: 'r-8-credit', memberPartyId, membership, sku: 'esim:airalo:IL-10GB-30D' }, now);
    await orders.create({ idempotencyKey: 'r-8-credit', memberPartyId, membership, sku: 'esim:airalo:IL-10GB-30D' }, now);
    expect((await entitlements.can(membership!, 'esim.dataGb', 1n, now)).remaining).toBe(afterCreate);
  });

  it('the top quantity, 10, orders and is priced for ten', async () => {
    const { memberPartyId } = await member(false, 50_000n);
    const o = await orders.create({ idempotencyKey: 'r-4-ten', memberPartyId, sku: 'insurance:cover-genius:gadget', quantity: 10, disclosuresAcknowledged: true }, now);
    expect(o).toMatchObject({ state: 'charged', quantity: 10, price: money(4_990n, 'USD') });
  });

  it('a refused order leaves nothing for the vendor: no row, no event queued for it', async () => {
    const { memberPartyId } = await member(false, 0n);
    const before = (await db.query<{ n: number }>(`select count(*)::int as n from ops.outbox`)).rows[0]!.n;
    await expect(orders.create({ idempotencyKey: 'r-5-empty', memberPartyId, sku }, now)).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
    expect((await db.query<{ n: number }>(`select count(*)::int as n from ops.outbox`)).rows[0]!.n).toBe(before);
  });
});

describe('the order\'s row and the credit it uses are written together (T-0557, T-2173, TST-MKT-001)', () => {
  const sku = 'esim:airalo:IL-5GB-30D';
  const planCode = 'club-plus';
  beforeAll(async () => {
    // A 20 GB credit, so that two 5 GB consumptions both fit and the race is about the key, not the limit.
    const plans = new PlanService(db);
    await plans.ensurePlan(planCode, 'Club plus');
    await plans.createVersion({ planCode, price: money(9_900n, 'USD'), termMonths: 10, entitlements: { 'esim.dataGb': { limit: '20', unit: 'gb', period: 'month' } }, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
  });
  async function plusMember(fundMinor = 10_000n) {
    const m = await member(false, fundMinor);
    const membership = await memberships.create({ idempotencyKey: `m:${m.memberPartyId}`, memberPartyId: m.memberPartyId, funderPartyId: uuidv7(), funderEmail: 'f@example.com', planCode }, now);
    return { ...m, membership };
  }
  const consumed = async (membershipId: string) => (await db.query<{ n: string }>(`select coalesce(sum(amount), 0)::text as n from billing.entitlement_consumption where membership_id = $1 and idempotency_key like 'addon:%'`, [membershipId])).rows[0]!.n;
  const used = async (membershipId: string) => (await db.query<{ n: string }>(`select coalesce(sum(used), 0)::text as n from billing.entitlement_usage where membership_id = $1`, [membershipId])).rows[0]!.n;
  const chargeJournals = async (id: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, [`addon:${id}:charge`])).rows[0]!.n;

  it('two creates with one key at once: one order, one charge journal, one order\'s units used, nothing used by the other', async () => {
    const { memberPartyId, membership } = await plusMember();
    const input = { idempotencyKey: 'c-1-race-key', memberPartyId, membership, sku };
    const [a, b] = await Promise.all([orders.create(input, now), orders.create(input, now)]);
    expect(a.id).toBe(b.id);
    expect(a).toMatchObject({ state: 'charged', credit: money(2500n, 'USD'), price: money(0n, 'USD') });
    expect((await db.query(`select 1 from addons.addon_order where idempotency_key = 'c-1-race-key'`)).rows).toHaveLength(1);
    expect(await chargeJournals(a.id)).toBe(1);
    expect(await used(membership.id)).toBe('5'); // one order's units, bigint-safe as text
    expect(await consumed(membership.id)).toBe('5');
    expect((await entitlements.can(membership, 'esim.dataGb', 1n, now)).remaining).toBe(15n);
    // The order's consumption is the only one there is: the other request wrote none, so it has nothing to hand back.
    expect((await db.query(`select 1 from billing.entitlement_consumption where idempotency_key = $1`, [`addon:${a.id}`])).rows).toHaveLength(1);
    expect((await db.query(`select 1 from billing.entitlement_consumption where membership_id = $1`, [membership.id])).rows).toHaveLength(1);
  });

  it('a loser that finds the credit already used up by the winner returns the winner\'s order, not LIMIT_EXCEEDED', async () => {
    // The 5 GB club plan: the winner takes all of it, the loser\'s own consume is refused.
    const { memberPartyId, membership } = await member();
    const input = { idempotencyKey: 'c-2-race-limit', memberPartyId, membership, sku };
    const [a, b] = await Promise.all([orders.create(input, now), orders.create(input, now)]);
    expect(a.id).toBe(b.id);
    expect(await used(membership!.id)).toBe('5');
    expect(await consumed(membership!.id)).toBe('5');
    expect(await chargeJournals(a.id)).toBe(1);
  });

  const consumptionKeys = async (membershipId: string) => (await db.query<{ k: string }>(`select idempotency_key as k from billing.entitlement_consumption where membership_id = $1 order by idempotency_key`, [membershipId])).rows.map((r) => r.k);

  /**
   * The next order insert fails. With `thenDown`, the database answers nothing after it, as for a process that stopped there:
   * no later step of the same request can put anything right.
   */
  function failOrderInsert(message: string, thenDown = false) {
    const realTransaction = db.transaction.bind(db);
    const realQuery = db.query.bind(db);
    let failed = false;
    const lost = () => Promise.reject(new Error(message));
    const spies = [
      vi.spyOn(db, 'query').mockImplementation(((text: string, params?: readonly unknown[]) => (failed && thenDown ? lost() : realQuery(text, params))) as typeof db.query),
      vi.spyOn(db, 'transaction').mockImplementation(((fn: Parameters<typeof realTransaction>[0]) =>
        failed && thenDown
          ? lost()
          : realTransaction((tx) =>
              fn({
                query: ((text: string, params?: readonly unknown[]) => {
                  if (failed || !text.includes('insert into addons.addon_order (')) return tx.query(text, params);
                  failed = true;
                  return lost();
                }) as typeof tx.query,
              }),
            )) as typeof db.transaction),
    ];
    return () => spies.forEach((s) => s.mockRestore());
  }

  it.each([
    ['the insert fails', false],
    ['the request stops at the insert, with nothing run after it', true],
  ])('an order that is not written uses no credit: %s (TST-MKT-001, TST-ESIM-002)', async (_name, thenDown) => {
    const { memberPartyId, membership, wallet } = await plusMember();
    const key = `c-3-insert-${String(thenDown)}`;
    const restore = failOrderInsert('disk full', thenDown);
    await expect(orders.create({ idempotencyKey: key, memberPartyId, membership, sku }, now).finally(restore)).rejects.toThrow('disk full');
    expect(await orders.byKey(key)).toBeUndefined();
    expect(await consumptionKeys(membership.id)).toEqual([]);
    expect(await used(membership.id)).toBe('0');
    // A retry with the same key starts clean: the credit is used once, under the order it went to, and the amounts and the journal are the order's.
    const retry = await orders.create({ idempotencyKey: key, memberPartyId, membership, sku }, now);
    expect(retry).toMatchObject({ state: 'charged', cost: money(2000n, 'USD'), listPrice: money(2500n, 'USD'), credit: money(2500n, 'USD'), price: money(0n, 'USD') });
    expect(await consumptionKeys(membership.id)).toEqual([`addon:${retry.id}`]);
    expect(await used(membership.id)).toBe('5');
    expect(await chargeJournals(retry.id)).toBe(1);
    expect(-(await ledger.balance(wallet, 'USD'))).toBe(10_000n);
  });

  it('an insert that commits but whose reply is lost keeps the credit: the order exists, so nothing is refunded and it is charged once', async () => {
    const { memberPartyId, membership } = await plusMember();
    let calls = 0;
    const real = db.transaction.bind(db);
    // Call 1 writes the credit and the order: it commits and then reports a lost connection.
    const spy = vi.spyOn(db, 'transaction').mockImplementation((async (fn: Parameters<typeof real>[0]) => {
      const out = await real(fn);
      if (++calls === 1) throw new Error('connection lost on the commit reply');
      return out;
    }) as typeof real);
    const o = await orders.create({ idempotencyKey: 'c-6-commit-lost', memberPartyId, membership, sku }, now).finally(() => spy.mockRestore());
    expect(o).toMatchObject({ state: 'charged', credit: money(2500n, 'USD'), price: money(0n, 'USD') });
    expect((await db.query(`select 1 from billing.entitlement_consumption where membership_id = $1 and idempotency_key like '%:refund'`, [membership.id])).rows).toHaveLength(0);
    expect(await used(membership.id)).toBe('5');
    const again = await orders.create({ idempotencyKey: 'c-6-commit-lost', memberPartyId, membership, sku }, now);
    expect(again.id).toBe(o.id);
    expect(await chargeJournals(o.id)).toBe(1);
    expect(await used(membership.id)).toBe('5');
    expect((await db.query(`select 1 from addons.addon_order where idempotency_key = 'c-6-commit-lost'`)).rows).toHaveLength(1);
  });

  it('a sequential replay of a charged key consumes nothing more', async () => {
    const { memberPartyId, membership } = await plusMember();
    const o = await orders.create({ idempotencyKey: 'c-4-replay', memberPartyId, membership, sku }, now);
    const rows = async () => (await db.query<{ n: number }>(`select count(*)::int as n from billing.entitlement_consumption where membership_id = $1`, [membership.id])).rows[0]!.n;
    expect(await rows()).toBe(1);
    expect(o.credit).toEqual(money(2500n, 'USD'));
    expect(await orders.create({ idempotencyKey: 'c-4-replay', memberPartyId, membership, sku }, now)).toEqual(o);
    expect(await rows()).toBe(1);
    expect(await used(membership.id)).toBe('5');
  });

  it('a refunded order still restores its credit exactly once', async () => {
    const { memberPartyId, membership } = await plusMember();
    const o = await orders.create({ idempotencyKey: 'c-5-refund', memberPartyId, membership, sku }, now);
    await orders.transition(o.id, 'failed', now, { failureCode: 'PROVIDER_UNAVAILABLE' });
    await orders.refund(o.id, now, 'vendor outage');
    expect(await used(membership.id)).toBe('0');
    expect(await consumed(membership.id)).toBe('0');
    expect((await db.query(`select 1 from billing.entitlement_consumption where idempotency_key = $1`, [`addon:${o.id}:refund`])).rows).toHaveLength(1);
    await expect(orders.refund(o.id, now, 'twice')).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await used(membership.id)).toBe('0');
  });
});

describe('an order is charged only what the wallet holds (T-2012)', () => {
  const sku = 'esim:airalo:IL-10GB-30D'; // $39.99, $20.00 after the monthly credit
  let partner = '';
  beforeAll(async () => {
    partner = await accounts.systemAccount('partner_settlement', 'USD');
  });
  afterEach(() => vi.restoreAllMocks());

  /** A member with the monthly credit and exactly the price after it. */
  async function round(key: string, minor = 2_000n) {
    const m = await member(true, minor);
    let moves = 0;
    /** Into the wallet, or out of it when negative. */
    const move = (amount: bigint) => ledger.post({ idempotencyKey: `${key}:move-${(moves += 1)}`, kind: 'load', postings: [{ accountId: partner, currency: 'USD', amountMinor: amount }, { accountId: m.wallet, currency: 'USD', amountMinor: -amount }] });
    const order = (item = sku) => orders.create({ idempotencyKey: key, memberPartyId: m.memberPartyId, membership: m.membership, sku: item }, now);
    const read = async () => {
      const o = (await orders.byKey(key))!;
      const events = await db.query<{ to_state: string }>('select to_state from addons.addon_order_event where order_id = $1 order by id', [o.id]);
      const journals = await db.query<{ k: string }>('select idempotency_key as k from ledger.journal where idempotency_key like $1 order by id', [`addon:${o.id}:%`]);
      return {
        states: events.rows.map((e) => e.to_state),
        code: o.failureCode,
        journals: journals.rows.map((j) => j.k.split(':')[2]),
        credit: (await entitlements.can(m.membership!, 'esim.dataGb', 1n, now)).remaining,
        wallet: -(await ledger.balance(m.wallet, 'USD')),
      };
    };
    return { ...m, move, order, read };
  }
  /** Runs `then` where the charge finds its accounts: past the check of the wallet, before the journal. */
  function beforeJournal(then: () => Promise<unknown>) {
    const real = accounts.systemAccount.bind(accounts);
    vi.spyOn(accounts, 'systemAccount').mockImplementationOnce(async (type, currency) => {
      await then();
      return real(type, currency);
    });
  }
  const refused = (wallet = 0n) => ({ states: ['created', 'failed', 'refunded'], code: 'INSUFFICIENT_FUNDS', journals: [], credit: 5n, wallet });

  it('money that leaves between the check and the charge: 422, the order ends refunded, nothing is posted and the credit is back once; a replay answers the same', async () => {
    const r = await round('t2012-leaves');
    beforeJournal(() => r.move(-1n));
    await expect(r.order()).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS', message: 'Not enough in the wallet for this purchase', extra: { available: '1999', currency: 'USD' } });
    expect(await r.read()).toEqual(refused(1_999n));
    await expect(r.order()).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
    await r.move(50_000n);
    await expect(r.order()).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
    expect(await r.read()).toEqual(refused(51_999n));
  });

  it.each(['before the credit is back', 'after the credit is back'] as const)('a stop between the two steps, %s, is finished by the replay, once', async (when) => {
    const r = await round(`t2012-stop-${when.slice(0, 6)}`);
    beforeJournal(() => r.move(-2_000n));
    const transition = orders.transition.bind(orders);
    if (when.startsWith('before')) vi.spyOn(orders, 'refund').mockRejectedValueOnce(new Error('stopped'));
    else
      vi.spyOn(orders, 'transition').mockImplementation(async (id, to, at, extra) => {
        if (to === 'refunded') throw new Error('stopped');
        return transition(id, to, at, extra);
      });
    await expect(r.order()).rejects.toThrow('stopped');
    vi.restoreAllMocks();
    expect(await r.read()).toEqual({ ...refused(), states: ['created', 'failed'], credit: when.startsWith('before') ? 0n : 5n });
    const both = await Promise.allSettled([r.order(), r.order()]);
    expect(both.map((x) => (x.status === 'rejected' ? (x.reason as { code: string }).code : x.status))).toEqual(['INSUFFICIENT_FUNDS', 'INSUFFICIENT_FUNDS']);
    expect(await r.read()).toEqual(refused());
  });

  it('an order already charged answers itself with an empty wallet', async () => {
    const r = await round('t2012-charged');
    const first = await r.order();
    expect(first).toMatchObject({ state: 'charged' });
    expect(await r.order()).toEqual(first);
    expect(await r.read()).toEqual({ states: ['created', 'charged'], code: undefined, journals: ['charge'], credit: 0n, wallet: 0n });
  });

  it('an order with nothing to pay is charged with an empty wallet', async () => {
    const r = await round('t2012-free', 0n);
    expect(await r.order('esim:airalo:IL-5GB-30D')).toMatchObject({ state: 'charged', price: money(0n, 'USD') });
    expect(await r.read()).toMatchObject({ journals: ['charge'], wallet: 0n });
  });

  it('a shortage found after another request charged the order fails nothing: the order is charged, once', async () => {
    const r = await round('t2012-other');
    const real = ledger.postNoOverdraft.bind(ledger);
    vi.spyOn(ledger, 'postNoOverdraft').mockImplementationOnce(async (input, guard) => {
      await real(input, guard);
      throw new DomainError('INSUFFICIENT_FUNDS', 'short', { available: '0', currency: 'USD' });
    });
    expect(await r.order()).toMatchObject({ state: 'charged' });
    expect(await r.read()).toMatchObject({ states: ['created', 'charged'], journals: ['charge'], credit: 0n, wallet: 0n });
  });

  it('an order that ended while its charge was on the way is not charged, and is answered as it ended', async () => {
    const r = await round('t2012-ended');
    beforeJournal(async () => orders.transition((await orders.byKey('t2012-ended'))!.id, 'failed', now, { failureCode: 'PROVIDER_UNAVAILABLE' }));
    expect(await r.order()).toMatchObject({ state: 'failed', failureCode: 'PROVIDER_UNAVAILABLE' });
    expect(await r.read()).toMatchObject({ journals: [], wallet: 2_000n });
  });

  it('a wallet emptied by the same key answers that order, not a shortage', async () => {
    const r = await round('t2012-twin', 3_999n);
    // The credit is used already, so both requests see the full price.
    await entitlements.consume(r.membership!, 'esim.dataGb', 5n, 't2012-twin-used', now);
    let first: unknown;
    vi.spyOn(orders, 'byKey').mockImplementationOnce(async () => {
      first = await r.order();
      return undefined;
    });
    expect(await r.order()).toEqual(first);
    expect(await r.read()).toMatchObject({ states: ['created', 'charged'], journals: ['charge'], wallet: 0n });
  });
});

describe('a new order follows the flag of its item, and an eSIM order is for one eSIM (T-1830)', () => {
  const sku = 'esim:airalo:IL-10GB-30D'; // $39.99, $20.00 after the monthly credit
  afterEach(() => {
    vi.restoreAllMocks();
    on.add('esim.airalo');
  });
  const read = async (m: { memberPartyId: string; membership?: MembershipRef | undefined; wallet: string }) => ({
    orders: (await db.query<{ state: string }>('select state from addons.addon_order where member_party_id = $1 order by id', [m.memberPartyId])).rows.map((r) => r.state),
    journals: (await db.query<{ k: string }>(`select j.idempotency_key as k from ledger.journal j join addons.addon_order o on j.idempotency_key like 'addon:' || o.id || ':%' where o.member_party_id = $1 order by j.id`, [m.memberPartyId])).rows.map((r) => r.k.split(':')[2]),
    credit: (await entitlements.can(m.membership!, 'esim.dataGb', 1n, now)).remaining,
    wallet: -(await ledger.balance(m.wallet, 'USD')),
  });
  const untouched = { orders: [], journals: [], credit: 5n, wallet: 10_000n };
  /** An order whose request stopped before (`charge`) or after (`transition`) its charge journal. */
  async function stopped(key: string, at: 'charge' | 'transition') {
    const m = await member();
    const order = () => orders.create({ idempotencyKey: key, memberPartyId: m.memberPartyId, membership: m.membership, sku }, now);
    const stop = vi.spyOn(orders, at).mockRejectedValueOnce(new Error('stopped'));
    await expect(order()).rejects.toThrow('stopped');
    stop.mockRestore();
    return { ...m, order };
  }

  it('a new order for an item whose flag is off is FEATURE_OFF and leaves nothing', async () => {
    const m = await member();
    on.delete('esim.airalo');
    await expect(orders.create({ idempotencyKey: 't1830-off', memberPartyId: m.memberPartyId, membership: m.membership, sku }, now)).rejects.toMatchObject({ code: 'FEATURE_OFF' });
    expect(await read(m)).toEqual(untouched);
  });

  it('a created order replayed with the flag off is not charged, and is charged once when it is on again', async () => {
    const r = await stopped('t1830-created', 'charge');
    on.delete('esim.airalo');
    const waiting = await r.order();
    expect(waiting).toMatchObject({ state: 'created' });
    expect(await r.order()).toEqual(waiting);
    expect(await read(r)).toEqual({ orders: ['created'], journals: [], credit: 0n, wallet: 10_000n });
    on.add('esim.airalo');
    expect(await r.order()).toMatchObject({ id: waiting.id, state: 'charged' });
    expect(await r.order()).toMatchObject({ id: waiting.id, state: 'charged' });
    expect(await read(r)).toEqual({ orders: ['charged'], journals: ['charge'], credit: 0n, wallet: 8_000n });
  });

  it('a created order whose charge is posted moves to charged with the flag off, and nothing more is posted', async () => {
    const r = await stopped('t1830-posted', 'transition');
    expect(await read(r)).toEqual({ orders: ['created'], journals: ['charge'], credit: 0n, wallet: 8_000n });
    on.delete('esim.airalo');
    expect(await r.order()).toMatchObject({ state: 'charged' });
    expect(await read(r)).toEqual({ orders: ['charged'], journals: ['charge'], credit: 0n, wallet: 8_000n });
  });

  it('a paid order is replayed, read, fulfilled or refunded with the flag off, and its key still names one request', async () => {
    const [a, b] = [await member(), await member()];
    const order = (m: typeof a, key: string, item = sku) => orders.create({ idempotencyKey: key, memberPartyId: m.memberPartyId, membership: m.membership, sku: item }, now);
    const [first, second] = [await order(a, 't1830-paid-a'), await order(b, 't1830-paid-b')];
    on.delete('esim.airalo');
    expect(await order(a, 't1830-paid-a')).toEqual(first);
    expect(await orders.get(first.id)).toEqual(first);
    await expect(order(a, 't1830-paid-a', 'esim:airalo:IL-5GB-30D')).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    await orders.transition(first.id, 'fulfilling', now);
    expect(await orders.transition(first.id, 'fulfilled', now)).toMatchObject({ state: 'fulfilled' });
    await orders.transition(second.id, 'failed', now, { failureCode: 'PROVIDER_UNAVAILABLE' });
    expect(await orders.refund(second.id, now, 'vendor outage')).toMatchObject({ state: 'refunded' });
    expect(await read(b)).toEqual({ orders: ['refunded'], journals: ['charge', 'refund'], credit: 5n, wallet: 10_000n });
  });

  it('a flag that cannot be read sells nothing, and an order that was paid is still answered', async () => {
    const [m, paid] = [await member(), await member()];
    const buy = (x: typeof m, key: string) => orders.create({ idempotencyKey: key, memberPartyId: x.memberPartyId, membership: x.membership, sku }, now);
    const first = await buy(paid, 't1830-unread-paid');
    const [waiting, posted] = [await stopped('t1830-unread-created', 'charge'), await stopped('t1830-unread-posted', 'transition')];
    vi.spyOn(flags, 'isOn').mockRejectedValue(new Error('flags unavailable'));
    await expect(buy(m, 't1830-unread-new')).rejects.toThrow('flags unavailable');
    await expect(waiting.order()).rejects.toThrow('flags unavailable');
    expect(await buy(paid, 't1830-unread-paid')).toEqual(first);
    expect(await posted.order()).toMatchObject({ state: 'charged' });
    expect(await read(m)).toEqual(untouched);
    expect(await read(waiting)).toMatchObject({ orders: ['created'], journals: [], wallet: 10_000n });
  });

  it('an eSIM order of two is VALIDATION_FAILED and leaves nothing', async () => {
    const m = await member();
    const input = { idempotencyKey: 't1830-two', memberPartyId: m.memberPartyId, membership: m.membership, sku };
    await expect(orders.create({ ...input, quantity: 2 }, now)).rejects.toMatchObject({ code: 'VALIDATION_FAILED', message: 'One eSIM per order' });
    expect(await read(m)).toEqual(untouched);
    expect(await orders.create({ ...input, quantity: 1 }, now)).toMatchObject({ state: 'charged', quantity: 1 }); // the key was not used up
  });

  it('an insurance order of two is unchanged', async () => {
    const m = await member();
    const o = await orders.create({ idempotencyKey: 't1830-insurance', memberPartyId: m.memberPartyId, sku: 'insurance:cover-genius:gadget', quantity: 2, disclosuresAcknowledged: true }, now);
    expect(o).toMatchObject({ state: 'charged', quantity: 2, price: money(998n, 'USD'), cost: money(800n, 'USD') });
    expect(await read(m)).toEqual({ orders: ['charged'], journals: ['charge'], credit: 5n, wallet: 9_002n });
  });

  it('an eSIM order of two that already exists is answered on replay', async () => {
    const m = await member();
    const id = uuidv7(now);
    await db.query(
      `insert into addons.addon_order (id, idempotency_key, member_party_id, sku, kind, provider, quantity, state, cost_minor, price_minor, list_price_minor, currency, market) values ($1, 't1830-old-two', $2, $3, 'esim', 'airalo', 2, 'charged', 6400, 7998, 7998, 'USD', 'IL')`,
      [id, m.memberPartyId, sku],
    );
    for (const flag of ['on', 'off']) {
      if (flag === 'off') on.delete('esim.airalo');
      expect(await orders.create({ idempotencyKey: 't1830-old-two', memberPartyId: m.memberPartyId, membership: m.membership, sku, quantity: 2 }, now)).toMatchObject({ id, state: 'charged', quantity: 2 });
    }
    expect(await read(m)).toEqual({ ...untouched, orders: ['charged'] });
  });
});

describe('an order is not made at a higher price than the one it was asked at (T-2225, TST-MKT-001, TST-ESIM-002)', () => {
  const TEN = 'esim:airalo:IL-10GB-30D'; // $39.99, $20.00 after the monthly credit
  const FIVE = 'esim:airalo:IL-5GB-30D'; // $25.00, nothing after the monthly credit
  const usd = (minor: bigint) => money(minor, 'USD');
  const higher = (price: string) => ({ code: 'QUOTE_EXPIRED', extra: { price, currency: 'USD' } });
  afterEach(() => vi.restoreAllMocks());

  async function asked(key: string, fundMinor = 10_000n) {
    const m = await member(true, fundMinor);
    const order = (expectedPrice?: Money, sku = TEN) => orders.create({ idempotencyKey: key, memberPartyId: m.memberPartyId, membership: m.membership, sku, ...(expectedPrice ? { expectedPrice } : {}) }, now);
    const takeCredit = () => entitlements.consume(m.membership!, 'esim.dataGb', 5n, `${key}:taken`, now);
    const read = async () => ({
      orders: (await db.query<{ state: string }>('select state from addons.addon_order where member_party_id = $1', [m.memberPartyId])).rows.map((r) => r.state),
      journals: (await db.query(`select 1 from ledger.journal j join addons.addon_order o on j.idempotency_key like 'addon:' || o.id || ':%' where o.member_party_id = $1`, [m.memberPartyId])).rows.length,
      consumed: (await db.query<{ k: string }>('select idempotency_key as k from billing.entitlement_consumption where membership_id = $1', [m.membership!.id])).rows.map((r) => r.k),
      wallet: -(await ledger.balance(m.wallet, 'USD')),
    });
    return { ...m, order, takeCredit, read };
  }
  const events = async () => (await db.query<{ n: number }>('select count(*)::int as n from ops.outbox')).rows[0]!.n;
  /** Runs `then` between the request's first reads and the transaction that writes the order. */
  function beforeWrite(then: () => Promise<unknown>) {
    const real = db.transaction.bind(db);
    vi.spyOn(db, 'transaction').mockImplementationOnce((async (fn: Parameters<typeof real>[0]) => {
      await then();
      return real(fn);
    }) as typeof real);
  }
  /** The write's own quote still sees the whole credit, so the credit is found used only when the write takes it. */
  const staleQuote = () => vi.spyOn(entitlements, 'can').mockResolvedValueOnce({ allowed: true, remaining: 5n, limit: 5n, unit: 'gb' });

  it.each(['before the write quotes', 'between the quote of the write and its use of the credit'] as const)('the credit taken by another %s: 409 with the price now and nothing left behind; the same key with that price is one order and one charge', async (when) => {
    const r = await asked(`t2225-taken-${when.slice(0, 6)}`);
    const queued = await events();
    beforeWrite(async () => {
      await r.takeCredit();
      if (when !== 'before the write quotes') staleQuote();
    });
    await expect(r.order(usd(2_000n))).rejects.toMatchObject(higher('3999'));
    expect(await r.read()).toEqual({ orders: [], journals: 0, consumed: [expect.stringContaining(':taken')], wallet: 10_000n });
    expect(await events()).toBe(queued);
    expect(await r.order(usd(3_999n))).toMatchObject({ state: 'charged', price: usd(3_999n), credit: usd(0n) });
    expect(await r.read()).toMatchObject({ orders: ['charged'], journals: 1, wallet: 6_001n });
  });

  it('with no expectedPrice, the price read at the start of the request stands in its place', async () => {
    const r = await asked('t2225-none');
    beforeWrite(r.takeCredit);
    await expect(r.order()).rejects.toMatchObject(higher('3999'));
    expect(await r.read()).toEqual({ orders: [], journals: 0, consumed: ['t2225-none:taken'], wallet: 10_000n });
    expect(await r.order()).toMatchObject({ state: 'charged', price: usd(3_999n) });
  });

  it('a price already higher than expected at the start is 409, ahead of the funds check: no order, no credit used', async () => {
    const r = await asked('t2225-start', 0n);
    for (const expected of [0n, 1_999n]) await expect(r.order(usd(expected))).rejects.toMatchObject(higher('2000'));
    expect(await r.read()).toEqual({ orders: [], journals: 0, consumed: [], wallet: 0n });
  });

  it('a price equal to or lower than expected goes through, at the price now; 0 is a price', async () => {
    const lower = await asked('t2225-lower');
    expect(await lower.order(usd(3_999n))).toMatchObject({ state: 'charged', price: usd(2_000n) });
    expect(await lower.read()).toMatchObject({ orders: ['charged'], wallet: 8_000n });
    const free = await asked('t2225-zero', 0n);
    expect(await free.order(usd(0n), FIVE)).toMatchObject({ state: 'charged', price: usd(0n) });
  });

  it('a negative expectedPrice, or one in another currency than the item, is 422 and leaves nothing', async () => {
    const r = await asked('t2225-bad');
    for (const expected of [usd(-1n), money(999_999n, 'ILS')]) await expect(r.order(expected)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(await r.read()).toEqual({ orders: [], journals: 0, consumed: [], wallet: 10_000n });
  });

  it('a key that has its order is answered with that order, whatever expectedPrice says', async () => {
    const r = await asked('t2225-replay');
    const first = await r.order(usd(2_000n));
    for (const expected of [undefined, usd(0n), usd(1n), usd(-1n), money(1n, 'ILS')]) expect(await r.order(expected)).toEqual(first);
    expect(await r.read()).toMatchObject({ orders: ['charged'], journals: 1, wallet: 8_000n });
  });

  it.each(['between the look for the key and the first quote', 'before the write quotes', 'between the quote of the write and its use of the credit'] as const)('the same key makes its order %s: both are answered with it', async (when) => {
    const r = await asked(`t2225-twin-${when.length}`);
    let first: unknown;
    const twin = async () => {
      first = await r.order(usd(2_000n));
    };
    if (when.startsWith('between the look'))
      vi.spyOn(orders, 'byKey').mockImplementationOnce(async () => {
        await twin();
        return undefined;
      });
    else
      beforeWrite(async () => {
        await twin();
        if (when !== 'before the write quotes') staleQuote();
      });
    const second = await r.order(usd(2_000n));
    expect(second).toEqual(first);
    expect(await r.read()).toMatchObject({ orders: ['charged'], journals: 1, wallet: 8_000n });
  });
});

describe('a refund to a closed account posts nothing (T-1832)', () => {
  const sku = 'esim:airalo:IL-10GB-30D';
  const close = (partyId: string) => db.query(`insert into identity.user_account (party_id, phone_index, phone_sealed, status, created_at) values ($1, $2, $3, 'closed', $4)`, [partyId, Buffer.from(partyId), Buffer.from(partyId), now]);
  const casesOf = async (id: string) => (await db.query<{ kind: string }>(`select kind from ops.case where payload->>'orderId' = $1`, [id])).rows.map((r) => r.kind);
  async function failed(key: string) {
    const m = await member();
    const o = await orders.create({ idempotencyKey: key, memberPartyId: m.memberPartyId, membership: m.membership, sku }, now);
    await orders.transition(o.id, 'failed', now, { failureCode: 'PROVIDER_UNAVAILABLE' });
    return { ...m, id: o.id };
  }

  it('the order stays failed, the credit stays used and one case is opened', async () => {
    const r = await failed('t1832-closed');
    await close(r.memberPartyId);
    for (let i = 0; i < 2; i += 1) expect(await orders.refund(r.id, now, 'vendor refused')).toMatchObject({ id: r.id, state: 'failed' });
    expect((await db.query(`select 1 from ledger.journal where idempotency_key = $1`, [`addon:${r.id}:refund`])).rows).toHaveLength(0);
    expect(-(await ledger.balance(r.wallet, 'USD'))).toBe(8_000n);
    expect((await entitlements.can(r.membership!, 'esim.dataGb', 1n, now)).remaining).toBe(0n);
    expect(await casesOf(r.id)).toEqual([ADDON_REFUND_CLOSED_CASE]);
  });

  it('a reversal posted before the account closed is finished, with no case', async () => {
    const r = await failed('t1832-closed-late');
    vi.spyOn(orders, 'transition').mockRejectedValueOnce(new Error('stopped after the reversal'));
    await expect(orders.refund(r.id, now, 'vendor refused')).rejects.toThrow('stopped');
    vi.restoreAllMocks();
    await close(r.memberPartyId);
    expect(await orders.refund(r.id, now, 'vendor refused')).toMatchObject({ state: 'refunded' });
    expect(-(await ledger.balance(r.wallet, 'USD'))).toBe(10_000n);
    expect(await casesOf(r.id)).toEqual([]);
  });
});

describe('POST /addon-orders needs a step-up like every money route (T-0542)', () => {
  const T = new Date('2026-11-10T09:00:00Z');
  let app: App;
  let access = '';
  let stepUp = '';
  let partyId = '';

  beforeAll(async () => {
    app = createApp({ db, registry: new SimulatorHost().registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => T, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'esim.airalo': true }) });
    const s = app.services;
    const started = await s.otp.start({ phone: '+972501000042', locale: 'he' });
    const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
    const device = new SimPasskeyDevice();
    const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Noa' });
    const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Noa', response: await device.register(r1.options!) });
    access = r2.tokens!.accessToken;
    const principal = await s.tokens.verifyAccess(access);
    partyId = principal.partyId;
    const su = await s.stepUp.start(principal);
    stepUp = (await s.stepUp.complete(principal, await device.authenticate(su.options))).stepUpToken;
    await accounts.provisionMember(partyId);
    const wallet = await accounts.memberAccount(partyId, 'wallet', 'USD');
    const partner = await accounts.systemAccount('partner_settlement', 'USD');
    await ledger.post({ idempotencyKey: `fund:http:${partyId}`, kind: 'load', postings: [{ accountId: partner, currency: 'USD', amountMinor: 10_000n }, { accountId: wallet, currency: 'USD', amountMinor: -10_000n }] });
  }, 60_000);

  const order = (body: Record<string, unknown>, key: string, headers: Record<string, string> = {}) =>
    dispatch(app, { method: 'POST', url: '/v1/addon-orders', headers: { authorization: `Bearer ${access}`, 'idempotency-key': key, ...headers }, rawBody: JSON.stringify(body), now: T });
  const orderCount = async () => (await db.query<{ n: number }>(`select count(*)::int as n from addons.addon_order where member_party_id = $1`, [partyId])).rows[0]!.n;

  it('without a step-up token it answers 401 STEP_UP_REQUIRED and creates nothing; with one it orders', async () => {
    const denied = await order({ sku: 'esim:airalo:IL-5GB-30D' }, 'http-1-no-stepup');
    expect(denied.body).toMatchObject({ status: 401, code: 'STEP_UP_REQUIRED' });
    expect(await orderCount()).toBe(0);
    const ok = await order({ sku: 'esim:airalo:IL-5GB-30D' }, 'http-1-with-stepup', { 'x-step-up': stepUp });
    expect(ok.status).toBe(201);
    expect(ok.body).toMatchObject({ sku: 'esim:airalo:IL-5GB-30D', state: 'charged' });
  });

  it('a bad quantity over HTTP is 422 VALIDATION_FAILED, including 0 (not silently 1) and a string', async () => {
    const before = await orderCount();
    for (const [i, quantity] of [0, -1, 1.5, 11, '2'].entries()) {
      const r = await order({ sku: 'esim:airalo:IL-5GB-30D', quantity }, `http-2-badqty-${i}`, { 'x-step-up': stepUp });
      expect(r.body).toMatchObject({ status: 422, code: 'VALIDATION_FAILED' });
    }
    expect(await orderCount()).toBe(before);
  });

  it('an empty wallet over HTTP is 422 INSUFFICIENT_FUNDS', async () => {
    // Spend whatever the wallet holds on $25 eSIMs (however many earlier tests ordered), then there is nothing left.
    const left = (await accounts.purses(partyId)).find((p) => p.currency === 'USD')!.available.minor;
    expect(left >= 2_500n && left <= 25_000n).toBe(true);
    for (let i = 0n; i < left / 2_500n; i += 1n) expect((await order({ sku: 'esim:airalo:IL-5GB-30D' }, `http-3-drain-wallet-${i}`, { 'x-step-up': stepUp })).status).toBe(201);
    const r = await order({ sku: 'esim:airalo:IL-5GB-30D' }, 'http-3-empty-wallet', { 'x-step-up': stepUp });
    expect(r.body).toMatchObject({ status: 422, code: 'INSUFFICIENT_FUNDS' });
  });
});
