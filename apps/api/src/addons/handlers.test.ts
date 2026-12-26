// TST-MKT-001 (T-1830): GET /catalogue lists, and POST /addon-orders sells, only an item whose own flag is on.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { SIM_OTP_CODE, SimPasskeyDevice } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';

const T = new Date('2026-11-10T09:00:00Z');
const AIRALO = 'esim:airalo:IL-5GB-30D';
const HOLAFLY = 'esim:holafly:IL-UNLIMITED';
const INSURANCE = 'insurance:cover-genius:gadget';
const CONCIERGE = 'concierge:partner:call';
const FLAG_OF = { [AIRALO]: 'esim.airalo', [HOLAFLY]: 'esim.holafly', [INSURANCE]: 'insurance.coverGenius', [CONCIERGE]: 'concierge.partner' };

const on = new Set<string>();
let db: TestDatabase;
let app: App;
let access = '';
let stepUp = '';
let partyId = '';

beforeAll(async () => {
  db = await createTestDatabase();
  const registry = new StaticFlags(undefined, { 'wallet.enabled': true });
  const flags = { isOn: (key: string) => on.has(key) || registry.isOn(key), keys: () => registry.keys() };
  app = createApp({ db, registry: new SimulatorHost().registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => T, flags });
  const s = app.services;
  const started = await s.otp.start({ phone: '+972501000043', locale: 'he' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const session = { otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Noa' };
  const r1 = await s.passkeys.register(session);
  access = (await s.passkeys.register({ ...session, response: await device.register(r1.options!) })).tokens!.accessToken;
  const principal = await s.tokens.verifyAccess(access);
  partyId = principal.partyId;
  stepUp = (await s.stepUp.complete(principal, await device.authenticate((await s.stepUp.start(principal)).options))).stepUpToken;
  await s.accounts.provisionMember(partyId);
  const wallet = await s.accounts.memberAccount(partyId, 'wallet', 'USD');
  const partner = await s.accounts.systemAccount('partner_settlement', 'USD');
  await s.ledger.post({ idempotencyKey: `fund:${partyId}`, kind: 'load', postings: [{ accountId: partner, currency: 'USD', amountMinor: 10_000n }, { accountId: wallet, currency: 'USD', amountMinor: -10_000n }] });
  await s.plans.ensurePlan('club', 'Club');
  await s.plans.createVersion({ planCode: 'club', price: money(4_900n, 'USD'), termMonths: 10, entitlements: { 'esim.dataGb': { limit: '5', unit: 'gb', period: 'month' } }, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
  await s.memberships.create({ idempotencyKey: `m:${partyId}`, memberPartyId: partyId, funderPartyId: uuidv7(), funderEmail: 'f@example.com', planCode: 'club' }, T);
  await db.query(
    `insert into addons.catalogue_item (sku, kind, provider, vendor_sku, title, attributes, cost_minor, price_minor, currency, active, synced_at) values
      ($1, 'esim', 'airalo', 'IL-5GB-30D', 'Israel 5 GB', '{"dataGb": 5}', 2000, 2500, 'USD', true, now()),
      ('esim:airalo:old', 'esim', 'airalo', 'old', 'Withdrawn', '{"dataGb": 1}', 100, 200, 'USD', false, now()),
      ($2, 'esim', 'holafly', 'IL-UNLIMITED', 'Israel unlimited', '{}', 3000, 3900, 'USD', true, now()),
      ($3, 'insurance', 'cover-genius', 'gadget', 'Gadget cover', '{"disclosures": {"licensedEntity": "Cover Co"}}', 400, 499, 'USD', true, now()),
      ($4, 'concierge', 'partner', 'call', 'A call', '{}', 100, 200, 'USD', true, now())`,
    [AIRALO, HOLAFLY, INSURANCE, CONCIERGE],
  );
}, 60_000);
afterAll(async () => db.close());
beforeEach(() => on.clear());

const catalogue = async () => {
  const r = await dispatch(app, { method: 'GET', url: '/v1/catalogue', headers: { authorization: `Bearer ${access}` }, rawBody: '', now: T });
  expect(r.status).toBe(200);
  return (r.body as { items: { sku: string }[] }).items;
};
const listed = async () => (await catalogue()).map((i) => i.sku);
const order = (sku: string, key: string, headers: Record<string, string> = { 'x-step-up': stepUp }) =>
  dispatch(app, { method: 'POST', url: '/v1/addon-orders', headers: { authorization: `Bearer ${access}`, 'idempotency-key': key, ...headers }, rawBody: JSON.stringify({ sku, disclosuresAcknowledged: true }), now: T });
const written = async () =>
  (await db.query(`select (select count(*)::int from addons.addon_order) as orders, (select count(*)::int from ledger.journal where kind = 'addon') as journals, (select count(*)::int from billing.entitlement_consumption) as credit`)).rows[0];

describe('the catalogue follows the flags (T-1830)', () => {
  it('with esim.airalo off the catalogue lists no Airalo item, on it does', async () => {
    expect(await catalogue()).toEqual([]);
    on.add('esim.airalo');
    expect(await catalogue()).toEqual([{ sku: AIRALO, kind: 'esim', title: 'Israel 5 GB', price: { minor: '2500', currency: 'USD' }, creditApplies: true, priceAfterCredit: { minor: '0', currency: 'USD' } }]);
  });

  it('a holafly item follows esim.holafly', async () => {
    on.add('esim.holafly');
    expect(await listed()).toEqual([HOLAFLY]);
  });

  it('each kind follows its own flag, one on and the others off', async () => {
    for (const [sku, flag] of Object.entries(FLAG_OF)) {
      on.clear();
      on.add(flag);
      expect(await listed()).toEqual([sku]);
    }
    for (const flag of Object.values(FLAG_OF)) on.add(flag);
    expect(await listed()).toEqual([CONCIERGE, AIRALO, HOLAFLY, INSURANCE]);
  });

  it('a page holds items on sale only: more than a page of others does not push one out', async () => {
    await db.query(`insert into addons.catalogue_item (sku, kind, provider, vendor_sku, title, cost_minor, price_minor, currency, synced_at) select 'esim:airalo:many-' || n, 'esim', 'airalo', 'many-' || n, 'Many', 100, 200, 'USD', now() from generate_series(1, 120) n`);
    on.add('insurance.coverGenius');
    expect(await catalogue()).toEqual([{ sku: INSURANCE, kind: 'insurance', title: 'Gadget cover', price: { minor: '499', currency: 'USD' }, disclosures: { licensedEntity: 'Cover Co' } }]);
    await db.query(`delete from addons.catalogue_item where vendor_sku like 'many-%'`);
  });
});

describe('a new order follows the flag of its item (T-1830)', () => {
  it('an order for an item whose flag is off is 404 FEATURE_OFF and leaves no order, journal or credit use', async () => {
    const before = await written();
    for (const [sku, flag] of Object.entries(FLAG_OF)) {
      on.clear();
      for (const other of Object.values(FLAG_OF)) if (other !== flag) on.add(other);
      expect((await order(sku, `t1830-http-off-${flag}`)).body).toMatchObject({ status: 404, code: 'FEATURE_OFF' });
    }
    expect(await written()).toEqual(before);
  });

  it('a replay after the flag went off answers the same order', async () => {
    on.add('esim.airalo');
    const first = await order(AIRALO, 't1830-http-replay');
    expect(first).toMatchObject({ status: 201, body: { sku: AIRALO, state: 'charged' } });
    const after = await written();
    on.clear();
    const again = await order(AIRALO, 't1830-http-replay');
    expect([again.status, again.body]).toEqual([first.status, first.body]);
    expect(await written()).toEqual(after);
  });

  it('step-up is still asked for first', async () => {
    const before = await written();
    for (const flag of ['off', 'on']) {
      if (flag === 'on') on.add('esim.airalo');
      expect((await order(AIRALO, 't1830-http-stepup', {})).body).toMatchObject({ status: 401, code: 'STEP_UP_REQUIRED' });
    }
    expect(await written()).toEqual(before);
  });
});

// REQ-ESIM-002 (T-1835): the price after the member's credit is the server's, and it is the price an order then charges.
describe('the price after credit comes from the server (T-1835, REQ-ESIM-002)', () => {
  const TEN = 'esim:airalo:IL-10GB-30D';
  let phones = 0;

  beforeAll(async () => {
    await db.query(`insert into addons.catalogue_item (sku, kind, provider, vendor_sku, title, attributes, cost_minor, price_minor, currency, synced_at) values ($1, 'esim', 'airalo', 'IL-10GB-30D', 'Israel 10 GB', '{"dataGb": 10}', 3200, 3999, 'USD', now())`, [TEN]);
  });
  afterAll(async () => void (await db.query('delete from addons.catalogue_item where sku = $1 and not exists (select 1 from addons.addon_order where sku = $1)', [TEN])));
  beforeEach(() => {
    on.add('esim.airalo');
    on.add('insurance.coverGenius');
  });

  /** A new signed-in member with a funded wallet, and by default a plan with 5 GB of data a month. */
  async function member(plan = true) {
    const s = app.services;
    phones += 1;
    const started = await s.otp.start({ phone: `+9725010018${String(phones).padStart(2, '0')}`, locale: 'he' });
    const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
    const device = new SimPasskeyDevice();
    const session = { otpSessionToken: verified.otpSessionToken!, deviceId: `phone-${phones}`, deviceName: 'Noa' };
    const r1 = await s.passkeys.register(session);
    const token = (await s.passkeys.register({ ...session, response: await device.register(r1.options!) })).tokens!.accessToken;
    const principal = await s.tokens.verifyAccess(token);
    const stepped = (await s.stepUp.complete(principal, await device.authenticate((await s.stepUp.start(principal)).options))).stepUpToken;
    const id = principal.partyId;
    await s.accounts.provisionMember(id);
    const wallet = await s.accounts.memberAccount(id, 'wallet', 'USD');
    const partner = await s.accounts.systemAccount('partner_settlement', 'USD');
    await s.ledger.post({ idempotencyKey: `fund:${id}`, kind: 'load', postings: [{ accountId: partner, currency: 'USD', amountMinor: 10_000n }, { accountId: wallet, currency: 'USD', amountMinor: -10_000n }] });
    if (plan) await s.memberships.create({ idempotencyKey: `m:${id}`, memberPartyId: id, funderPartyId: uuidv7(), funderEmail: 'f@example.com', planCode: 'club' }, T);
    const page = async () => {
      const r = await dispatch(app, { method: 'GET', url: '/v1/catalogue', headers: { authorization: `Bearer ${token}` }, rawBody: '', now: T });
      expect(r.status).toBe(200);
      return (r.body as { items: { sku: string; price: unknown; creditApplies?: boolean; priceAfterCredit?: unknown }[] }).items;
    };
    const item = async (sku: string) => (await page()).find((i) => i.sku === sku)!;
    const buy = (sku: string, extra: Record<string, unknown> = {}) => dispatch(app, { method: 'POST', url: '/v1/addon-orders', headers: { authorization: `Bearer ${token}`, 'idempotency-key': `t1835-${phones}-${sku}`, 'x-step-up': stepped }, rawBody: JSON.stringify({ sku, ...extra }), now: T });
    const left = async () => (await s.entitlements.can((await s.memberships.forMember(id))!, 'esim.dataGb', 1n, T)).remaining;
    return { page, item, buy, left };
  }
  const usd = (minor: string) => ({ minor, currency: 'USD' });

  it('a plan the credit covers in full answers 0 after credit', async () => {
    const m = await member();
    const reads = vi.spyOn(app.services.memberships, 'forMember');
    try {
      const items = await m.page();
      expect(items.find((i) => i.sku === AIRALO)).toMatchObject({ price: usd('2500'), creditApplies: true, priceAfterCredit: usd('0') });
      expect(reads).toHaveBeenCalledTimes(1);
      const insurance = items.find((i) => i.sku === INSURANCE)!;
      expect([insurance.creditApplies, insurance.priceAfterCredit]).toEqual([undefined, undefined]);
    } finally {
      reads.mockRestore();
    }
  });

  it('a 10 GB plan with 5 GB left answers half', async () => {
    const m = await member();
    // The credit is the whole minor units of half the price, as the order computes it.
    expect(await m.item(TEN)).toMatchObject({ price: usd('3999'), creditApplies: true, priceAfterCredit: usd('2000') });
  });

  it('no membership and no credit left answer neither field', async () => {
    const none = await member(false);
    const used = await member();
    expect((await used.buy(AIRALO)).status).toBe(201);
    expect(await used.left()).toBe(0n);
    for (const m of [none, used]) {
      const items = await m.page();
      expect(items.map((i) => i.sku)).toContain(TEN);
      for (const i of items) {
        expect(i).not.toHaveProperty('creditApplies');
        expect(i).not.toHaveProperty('priceAfterCredit');
      }
    }
  });

  it('the quote consumes nothing: the same page twice is equal and the entitlement is unchanged', async () => {
    const m = await member();
    const before = await written();
    const first = await m.page();
    expect(await m.page()).toEqual(first);
    expect(await m.left()).toBe(5n);
    expect(await written()).toEqual(before);
  });

  it('the price after credit equals the price of an order made right after', async () => {
    for (const [sku, after, credit] of [[AIRALO, '0', '2500'], [TEN, '2000', '1999']] as const) {
      const m = await member();
      expect((await m.item(sku)).priceAfterCredit).toEqual(usd(after));
      expect((await m.buy(sku)).body).toMatchObject({ sku, price: usd(after), creditApplied: usd(credit) });
    }
  });

  it('a price higher than the body\'s expectedPrice is 409 QUOTE_EXPIRED with the price now as a string of minor units, and the same key then orders at it (T-2225)', async () => {
    const m = await member();
    const before = await written();
    const refused = await m.buy(TEN, { expectedPrice: usd('0') });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ status: 409, code: 'QUOTE_EXPIRED', price: '2000', currency: 'USD' });
    expect(await written()).toEqual(before);
    expect(await m.left()).toBe(5n);
    expect(await m.buy(TEN, { expectedPrice: usd('2000') })).toMatchObject({ status: 201, body: { state: 'charged', price: usd('2000') } });
  });

  it('expectedPrice 0 orders what the credit covers in full (T-2225)', async () => {
    const m = await member();
    expect(await m.buy(AIRALO, { expectedPrice: usd('0') })).toMatchObject({ status: 201, body: { price: usd('0') } });
  });

  it('a negative or malformed expectedPrice, or one in another currency than the item, is 422 and leaves nothing (T-2225)', async () => {
    const m = await member();
    const before = await written();
    const bad = [null, 2000, '2000', {}, JSON.parse('{"minor": 2000, "currency": "USD"}') as unknown, { minor: '20.00', currency: 'USD' }, { minor: '', currency: 'USD' }, { minor: '2000' }, { minor: '2000', currency: 'EUR' }, usd('-1'), { minor: '999999', currency: 'ILS' }];
    for (const expectedPrice of bad) {
      expect((await m.buy(TEN, { expectedPrice })).body, JSON.stringify(expectedPrice)).toMatchObject({ status: 422, code: 'VALIDATION_FAILED' });
    }
    expect(await written()).toEqual(before);
    expect(await m.left()).toBe(5n);
  });
});
