// TST-MKT-001, TST-ESIM-002 (T-1834): a member reads their own add-on orders, a page of them and one, and nobody else's.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { SIM_OTP_CODE, SimPasskeyDevice } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { EntitlementService } from '../billing/entitlements.ts';
import { PlanService } from '../billing/plans.ts';
import { AccountService } from '../ledger/accounts.ts';
import { PostgresLedger } from '../ledger/post.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { CreditService } from './credit.ts';
import { AddonOrderService } from './orders.ts';

const T = new Date('2026-11-10T09:00:00Z');
// Opaque on purpose: a sku is the catalogue's own name, returned as the catalogue and purchase answers return it.
const SKU = 'opaque:plan-a';
const COVER = 'opaque:cover-b';
const ICCID = '8997200000000000017';
const LPA = 'LPA:1$smdp.example$ACTIVATE-ME';
const INSTALL = 'https://install.example/i/abc123';
const ADDON_FLAGS = ['esim.airalo', 'esim.holafly', 'insurance.coverGenius', 'concierge.partner'];

type Body = Record<string, unknown>;
type Page = { items: Body[]; nextCursor?: string };

let db: TestDatabase;
let app: App;
let noa: { access: string; partyId: string };
let dan: { access: string; partyId: string };

beforeAll(async () => {
  db = await createTestDatabase();
  const registry = new StaticFlags(undefined, { 'wallet.enabled': true });
  // Every add-on flag is off for the whole file.
  const flags = { isOn: async (key: string) => !ADDON_FLAGS.includes(key) && registry.isOn(key), keys: () => registry.keys() };
  app = createApp({ db, registry: new SimulatorHost().registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => T, flags });
  noa = await signIn('+972501000051', 'iphone-noa');
  dan = await signIn('+972501000052', 'iphone-dan');
  await db.query(
    `insert into addons.catalogue_item (sku, kind, provider, vendor_sku, title, attributes, cost_minor, price_minor, currency, synced_at) values
      ($1, 'esim', 'prv-zzz', 'vnd-sku-zzz', 'Israel 5 GB', '{"dataGb": 5}', 197319731973, 2500, 'USD', now()),
      ($2, 'insurance', 'prv-yyy', 'vnd-sku-yyy', 'Gadget cover', '{}', 373, 499, 'USD', now())`,
    [SKU, COVER],
  );
}, 60_000);
afterAll(async () => db.close());
beforeEach(async () => {
  await db.query('delete from addons.addon_order_event');
  await db.query('delete from addons.addon_order');
});

async function signIn(phone: string, deviceId: string): Promise<{ access: string; partyId: string }> {
  const s = app.services;
  const started = await s.otp.start({ phone, locale: 'he' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const session = { otpSessionToken: verified.otpSessionToken!, deviceId, deviceName: deviceId };
  const first = await s.passkeys.register(session);
  const access = (await s.passkeys.register({ ...session, response: await device.register(first.options!) })).tokens!.accessToken;
  return { access, partyId: (await s.tokens.verifyAccess(access)).partyId };
}

interface Seed {
  sku?: string;
  kind?: string;
  provider?: string;
  state?: string;
  at?: Date;
  price?: bigint;
  credit?: bigint;
  fulfilment?: Record<string, unknown>;
  failureCode?: string;
}

async function seed(member: { partyId: string }, o: Seed = {}): Promise<string> {
  const at = o.at ?? T;
  const id = uuidv7(at);
  await db.query(
    `insert into addons.addon_order (id, idempotency_key, member_party_id, sku, kind, provider, quantity, state, cost_minor, price_minor, list_price_minor, credit_minor, currency, fulfilment, failure_code, created_at, updated_at, market)
     values ($1, $2, $3, $4, $5, $6, 1, $7, 197319731973, $8, 2500, $9, 'USD', $10, $11, $12, $12, 'IL')`,
    [id, `key-${id}`, member.partyId, o.sku ?? SKU, o.kind ?? 'esim', o.provider ?? 'prv-zzz', o.state ?? 'charged', (o.price ?? 2500n).toString(), (o.credit ?? 0n).toString(), o.fulfilment ? JSON.stringify(o.fulfilment) : null, o.failureCode ?? null, at],
  );
  return id;
}

const get = (url: string, who: { access: string } | undefined = noa) =>
  dispatch(app, { method: 'GET', url: `/v1${url}`, headers: who ? { authorization: `Bearer ${who.access}` } : {}, rawBody: '', now: T });

async function page(query = '', who = noa): Promise<Page> {
  const r = await get(`/addon-orders${query}`, who);
  expect(r.status).toBe(200);
  return r.body as Page;
}

/** Every page from the first, following `nextCursor`. */
async function pages(query: Record<string, string> = {}): Promise<Body[][]> {
  const all: Body[][] = [];
  let cursor: string | undefined;
  do {
    const q = new URLSearchParams({ ...query, ...(cursor ? { cursor } : {}) }).toString();
    const p = await page(q ? `?${q}` : '');
    all.push(p.items);
    cursor = p.nextCursor;
  } while (cursor && all.length < 20);
  return all;
}

const ids = (items: Body[]) => items.map((i) => i['id']);
/** A problem body without the id that is new on every request. */
const problem = (r: { status: number; body?: unknown }) => {
  const { traceId: _traceId, ...rest } = r.body as Body;
  return { status: r.status, ...rest };
};
const activation = { iccid: ICCID, lpa: LPA, installUrl: INSTALL };

describe('reading own add-on orders (T-1834)', () => {
  it("lists the caller's own orders newest first and pages without a gap or a repeat, also for orders made in one millisecond", async () => {
    const newest: string[] = [];
    for (let i = 0; i < 3; i++) newest.push(await seed(noa, { at: new Date(T.getTime() - i * 1000) }));
    const together: string[] = [];
    for (let i = 0; i < 40; i++) together.push(await seed(noa, { at: new Date(T.getTime() - 60_000) }));
    const oldest = await seed(noa, { at: new Date(T.getTime() - 120_000) });
    const theirs = await seed(dan, { at: new Date(T.getTime() - 60_000) });

    const all = await pages();
    expect(all.map((p) => p.length)).toEqual([20, 20, 4]);
    expect(ids(all.flat())).toEqual([...newest, ...together.sort().reverse(), oldest]);
    expect(ids(all.flat())).not.toContain(theirs);
  });

  it('a page of exactly 20 has no cursor, and a member with no order gets an empty list', async () => {
    for (let i = 0; i < 20; i++) await seed(noa);
    const p = await page();
    expect(p.items).toHaveLength(20);
    expect(p).not.toHaveProperty('nextCursor');
    expect(await page('', dan)).toEqual({ items: [] });
  });

  it("another member's order is 404, the same body as an unknown id", async () => {
    const mine = await seed(noa, { state: 'fulfilled', fulfilment: activation });
    const theirs = await seed(dan, { state: 'fulfilled', fulfilment: { iccid: '8997200000000000999', lpa: 'LPA:1$smdp.example$THEIRS', installUrl: 'https://install.example/i/theirs' } });

    const other = await get(`/addon-orders/${theirs}`);
    const unknown = await get(`/addon-orders/${uuidv7(T)}`);
    expect(problem(other)).toMatchObject({ status: 404, code: 'NOT_FOUND', detail: 'Order not found' });
    expect(problem(other)).toEqual(problem(unknown));
    expect(JSON.stringify(other)).not.toMatch(/THEIRS|theirs|8997200000000000999/);
    expect((await get(`/addon-orders/${mine}`, dan)).status).toBe(404);
    expect((await get(`/addon-orders/${theirs}`, dan)).status).toBe(200);
    expect(ids((await page()).items)).toEqual([mine]);
    expect(ids((await page('', dan)).items)).toEqual([theirs]);
  });

  it("a cursor another member was given still answers only the caller's own orders", async () => {
    const theirs: string[] = [];
    for (let i = 0; i < 21; i++) theirs.push(await seed(dan, { at: new Date(T.getTime() - i * 1000) }));
    const mine = await seed(noa, { at: new Date(T.getTime() - 3_600_000) });
    const cursor = (await page('', dan)).nextCursor!;
    expect(ids((await page(`?cursor=${cursor}`)).items)).toEqual([mine]);
  });

  it('a malformed id is 404', async () => {
    await seed(noa);
    const unknown = problem(await get(`/addon-orders/${uuidv7(T)}`));
    expect(unknown).toMatchObject({ status: 404, code: 'NOT_FOUND', detail: 'Order not found' });
    for (const id of ['not-an-id', '1', "1'%20or%20'1'='1", `${uuidv7(T)}x`]) expect(problem(await get(`/addon-orders/${id}`)), id).toEqual(unknown);
  });

  it('a cursor or a kind the API does not give is 422', async () => {
    const forged = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
    for (const q of ['cursor=nonsense', `cursor=${forged({ at: 'yesterday', id: uuidv7(T) })}`, `cursor=${forged({ at: '+275760-09-13T00:00:00.000Z', id: uuidv7(T) })}`, `cursor=${forged({ at: T.toISOString(), id: 'x' })}`, 'kind=flights', 'kind=']) {
      const r = await get(`/addon-orders?${q}`);
      expect(r.status, q).toBe(422);
      expect((r.body as Body)['code'], q).toBe('VALIDATION_FAILED');
    }
  });

  it('the list carries no activation data', async () => {
    await seed(noa, { state: 'fulfilled', fulfilment: activation });
    const p = await page();
    expect(p.items).toHaveLength(1);
    expect(p.items[0]).not.toHaveProperty('fulfilment');
    for (const secret of Object.values(activation)) expect(JSON.stringify(p)).not.toContain(secret);
  });

  it('one fulfilled order carries iccid, lpa and install link with no-store', async () => {
    const usage = { usedMb: 4200.5, totalMb: 5120, leftPct: 17, expiresAt: '2026-11-20T00:00:00Z', polledAt: '2026-11-10T08:00:00.000Z' };
    const id = await seed(noa, { state: 'fulfilled', price: 0n, credit: 2500n, fulfilment: { ...activation, ...usage, note: 'vendor-internal-note' } });
    const r = await get(`/addon-orders/${id}`);
    expect(r.status).toBe(200);
    expect(r.headers?.['cache-control']).toBe('no-store');
    const summary = { id, sku: SKU, kind: 'esim', title: 'Israel 5 GB', state: 'fulfilled', price: { minor: '0', currency: 'USD' }, creditApplied: { minor: '2500', currency: 'USD' }, createdAt: T.toISOString(), updatedAt: T.toISOString(), usage };
    expect(r.body).toEqual({ ...summary, fulfilment: activation });
    expect((await page()).items).toEqual([summary]);
  });

  it('activation data is answered for a fulfilled eSIM alone, and usage only once the poller has written it', async () => {
    const onTheWay = await seed(noa, { state: 'fulfilling', fulfilment: activation });
    const cover = await seed(noa, { sku: COVER, kind: 'insurance', provider: 'prv-yyy', state: 'fulfilled', fulfilment: { policyId: 'pol-1', ...activation } });
    const fresh = await seed(noa, { state: 'fulfilled', fulfilment: activation });
    for (const id of [onTheWay, cover]) {
      const r = await get(`/addon-orders/${id}`);
      expect(r.status).toBe(200);
      const body = r.body as Body;
      expect(body).not.toHaveProperty('fulfilment');
      for (const secret of Object.values(activation)) expect(JSON.stringify(body)).not.toContain(secret);
    }
    expect((await get(`/addon-orders/${fresh}`)).body).not.toHaveProperty('usage');
  });

  it('a refunded order shows its state, price and refund time', async () => {
    const at = new Date('2026-11-08T12:00:00Z');
    const id = await seed(noa, { state: 'refunded', at, failureCode: 'VENDOR_REFUSED_ZZZ' });
    const steps: [string | null, string, string][] = [
      [null, 'created', '2026-11-08T12:00:00Z'],
      ['created', 'charged', '2026-11-08T12:00:01Z'],
      ['charged', 'failed', '2026-11-08T12:05:00Z'],
      ['failed', 'refunded', '2026-11-08T12:06:00Z'],
    ];
    for (const [from, to, when] of steps) await db.query(`insert into addons.addon_order_event (order_id, from_state, to_state, at) values ($1, $2, $3, $4)`, [id, from, to, when]);
    const failed = await seed(noa, { state: 'failed', failureCode: 'VENDOR_REFUSED_ZZZ' });
    await db.query(`insert into addons.addon_order_event (order_id, from_state, to_state, at) values ($1, 'charged', 'failed', $2)`, [failed, T]);

    const expected = { id, sku: SKU, kind: 'esim', title: 'Israel 5 GB', state: 'refunded', price: { minor: '2500', currency: 'USD' }, creditApplied: { minor: '0', currency: 'USD' }, createdAt: at.toISOString(), updatedAt: at.toISOString(), refundedAt: '2026-11-08T12:06:00.000Z' };
    expect((await get(`/addon-orders/${id}`)).body).toEqual(expected);
    expect((await page()).items[1]).toEqual(expected);
    expect((await get(`/addon-orders/${failed}`)).body).not.toHaveProperty('refundedAt');
  });

  it('the one-order read and the list say what was taken from the wallet, and nothing where nothing was taken (T-1836)', async () => {
    const ledger = new PostgresLedger(db);
    const accounts = new AccountService(db, ledger);
    const credit = new CreditService(new EntitlementService(db, new PlanService(db)));
    const orders = new AddonOrderService(db, ledger, accounts, credit, { isOn: async () => true });
    await accounts.provisionMember(noa.partyId);
    const wallet = await accounts.memberAccount(noa.partyId, 'wallet', 'USD');
    const partner = await accounts.systemAccount('partner_settlement', 'USD');
    await ledger.post({ idempotencyKey: 't1836-fund', kind: 'load', postings: [{ accountId: partner, currency: 'USD', amountMinor: 5_000n }, { accountId: wallet, currency: 'USD', amountMinor: -5_000n }] });

    const paid = (await orders.create({ idempotencyKey: 't1836-paid-order', memberPartyId: noa.partyId, sku: SKU }, T)).id;
    const returned = (await orders.create({ idempotencyKey: 't1836-returned-order', memberPartyId: noa.partyId, sku: SKU }, T)).id;
    await orders.transition(returned, 'failed', T, { failureCode: 'VENDOR_REFUSED_ZZZ' });
    // Failed with the money still to be returned: the amount is the same one.
    const returning = (await get(`/addon-orders/${returned}`)).body as Body;
    expect(returning).toMatchObject({ state: 'failed', charged: { minor: '2500', currency: 'USD' } });
    await orders.refund(returned, T, 'not delivered');
    // Orders with no charge journal: they carry a price, and nothing left the wallet for them.
    const unpaid = [await seed(noa, { state: 'refunded', failureCode: 'INSUFFICIENT_FUNDS' }), await seed(noa, { state: 'failed', failureCode: 'INSUFFICIENT_FUNDS' }), await seed(noa, { state: 'created' })];

    // Covered by credit in full: its charge journal moves the cost and the commission, and nothing of the member's.
    const covered = await seed(noa, { state: 'fulfilled', price: 0n, credit: 2500n });
    const payable = await accounts.systemAccount('addon_payable', 'USD');
    const feeIncome = await accounts.systemAccount('fee_income', 'USD');
    await ledger.post({ idempotencyKey: `addon:${covered}:charge`, kind: 'addon', postings: [{ accountId: payable, currency: 'USD', amountMinor: -1_973n }, { accountId: feeIncome, currency: 'USD', amountMinor: 1_973n }] });
    expect((await get(`/addon-orders/${covered}`)).body).not.toHaveProperty('charged');

    const listed = (await page()).items;
    for (const id of [paid, returned, ...unpaid]) {
      const one = (await get(`/addon-orders/${id}`)).body as Body;
      expect(listed.find((i) => i['id'] === id), id).toMatchObject({ id, price: { minor: '2500' } });
      for (const body of [one, listed.find((i) => i['id'] === id)!]) {
        if (unpaid.includes(id)) expect(body, id).not.toHaveProperty('charged');
        else expect(body['charged'], id).toEqual({ minor: '2500', currency: 'USD' });
      }
    }
  });

  it('cost, provider, failure code and vendor ids never appear, asserted over the whole body', async () => {
    const orderIds = [
      await seed(noa, { state: 'failed', failureCode: 'VENDOR_REFUSED_ZZZ' }),
      await seed(noa, { state: 'fulfilling' }),
      await seed(noa, { state: 'fulfilled', fulfilment: { ...activation, vendorOrderId: 'vnd-order-zzz', cost: '197319731973', provider: 'prv-zzz' } }),
    ];
    for (const [i, id] of orderIds.entries()) {
      await db.query(`insert into ops.external_ref (entity_type, entity_id, provider, external_id) values ('addon_order', $1, 'prv-zzz', $2)`, [id, `vnd-ref-zzz-${i}`]);
      await db.query(`insert into ops.workflow_marker (kind, subject_id, value) values ('addon_purchase_attempt', $1, 'attempt-zzz')`, [id]);
    }
    const bodies = [await page(), ...(await Promise.all(orderIds.map(async (id) => (await get(`/addon-orders/${id}`)).body)))];
    expect((bodies[0] as Page).items).toHaveLength(3);
    const whole = JSON.stringify(bodies);
    for (const hidden of ['197319731973', 'prv-zzz', 'vnd-sku-zzz', 'vnd-order-zzz', 'vnd-ref-zzz', 'attempt-zzz', 'VENDOR_REFUSED_ZZZ', 'key-', noa.partyId]) expect(whole).not.toContain(hidden);
    expect(whole).not.toMatch(/"(cost|margin|provider|failureCode|vendorOrderId|idempotencyKey|memberPartyId|listPrice|quantity|market)/i);
  });

  it('reads answer with every add-on flag off', async () => {
    for (const flag of ADDON_FLAGS) expect(await app.services.flags.isOn(flag), flag).toBe(false);
    const id = await seed(noa, { state: 'fulfilled', fulfilment: activation });
    expect(ids((await page()).items)).toEqual([id]);
    expect((await get(`/addon-orders/${id}`)).body).toMatchObject({ fulfilment: activation });
  });

  it('a caller without a bearer is 401', async () => {
    const id = await seed(noa);
    for (const url of ['/addon-orders', `/addon-orders/${id}`]) {
      const r = await dispatch(app, { method: 'GET', url: `/v1${url}`, headers: {}, rawBody: '', now: T });
      expect(r.status, url).toBe(401);
    }
  });

  it('the kind filter keeps the order and the paging', async () => {
    const esims: string[] = [];
    const covers: string[] = [];
    for (let i = 0; i < 50; i++) {
      const at = new Date(T.getTime() - i * 1000);
      if (i % 2 === 0) esims.push(await seed(noa, { at }));
      else covers.push(await seed(noa, { at, sku: COVER, kind: 'insurance', provider: 'prv-yyy' }));
    }
    await seed(dan);
    const esim = await pages({ kind: 'esim' });
    expect(esim.map((p) => p.length)).toEqual([20, 5]);
    expect(ids(esim.flat())).toEqual(esims);
    expect(ids((await pages({ kind: 'insurance' })).flat())).toEqual(covers);
    expect(await page('?kind=concierge')).toEqual({ items: [] });
  });
});
