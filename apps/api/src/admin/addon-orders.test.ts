// TST-MKT-001, TST-ADM-005 (T-1839, REQ-MKT-001, REQ-ADM-005): staff read the market's add-on orders, a filtered list and one order with its
// history, over dispatch(app) on PGlite with the real migrations. What a role does not see is asserted over the whole body.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { uuidv7 } from '@zuz/domain';
import { SimulatorHost } from '@zuz/simulators';
import { ADDON_FULFILMENT_UNKNOWN_CASE, ADDON_REFUND_CLOSED_CASE } from '../addons/orders.ts';
import { createApp, type App } from '../app.ts';
import { InMemoryIdentityRepository } from '../auth/repository.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { openCase } from '../ops/cases.ts';
import { linkRef } from '../ops/external-ref.ts';
import { putMarker } from '../ops/workflow-marker.ts';
import { dispatch } from '../server.ts';
import { signedUp } from '../test-accounts.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { staffFor } from '../test-staff.ts';

const T = new Date('2026-11-10T09:00:00Z');
const SKU = 'opaque:plan-a';
const COVER = 'opaque:cover-b';
const ICCID = '8997200000000004821';
const LPA = 'LPA:1$smdp.example$ACTIVATE-ME';
const INSTALL = 'https://install.example/i/abc123';
const NAME = 'Noa Examplestein';
const PHONE = '+972501839001';

type Body = Record<string, unknown>;
type Page = { items: Body[]; nextCursor?: string };

let db: TestDatabase;
let app: App;
let privateKey: CryptoKey;
const identity = new InMemoryIdentityRepository();
const noa = uuidv7(new Date('2026-10-01T09:00:00Z'));
const dan = uuidv7(new Date('2026-10-02T09:00:00Z'));

beforeAll(async () => {
  db = await createTestDatabase();
  const pair = await generateKeyPair('ES256');
  privateKey = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' };
  const registry = new StaticFlags(undefined, { 'wallet.enabled': true });
  // Every add-on flag is off for the whole file.
  const flags = { isOn: async (key: string) => !['esim.airalo', 'esim.holafly', 'insurance.coverGenius', 'concierge.partner'].includes(key) && registry.isOn(key), keys: () => registry.keys() };
  app = createApp({ db, registry: new SimulatorHost().registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', identity, staffJwks: [jwk], clock: () => T, flags });
  await identity.createUser({ partyId: noa, phone: PHONE, status: 'active', roles: ['member'], createdAt: T.toISOString() });
  const institution = uuidv7(T);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [institution]);
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, $3, $4, 'active')`, [uuidv7(T), institution, NAME, noa]);
  await db.query(
    `insert into addons.catalogue_item (sku, kind, provider, vendor_sku, title, attributes, cost_minor, price_minor, currency, synced_at) values
      ($1, 'esim', 'prv-zzz', 'vnd-sku-zzz', 'Israel 5 GB', '{}', 1973, 2500, 'USD', now()),
      ($2, 'insurance', 'prv-yyy', 'vnd-sku-yyy', 'Gadget cover', '{}', 373, 499, 'USD', now())`,
    [SKU, COVER],
  );
}, 60_000);
afterAll(async () => db.close());
beforeEach(async () => {
  await db.query('delete from addons.addon_order_event');
  await db.query('delete from addons.addon_order');
});

interface Seed {
  member?: string;
  kind?: 'esim' | 'insurance';
  state?: string;
  at?: Date;
  market?: 'IL' | 'US';
  credit?: bigint;
  fulfilment?: Record<string, unknown>;
  failureCode?: string;
}

async function seed(o: Seed = {}): Promise<string> {
  const at = o.at ?? T;
  const id = uuidv7(at);
  const esim = (o.kind ?? 'esim') === 'esim';
  await db.query(
    `insert into addons.addon_order (id, idempotency_key, member_party_id, sku, kind, provider, quantity, state, cost_minor, price_minor, list_price_minor, credit_minor, currency, fulfilment, failure_code, created_at, updated_at, market)
     values ($1, $2, $3, $4, $5, $6, 1, $7, 1973, $8, 2500, $9, 'USD', $10, $11, $12, $12, $13)`,
    [id, `key-${id}`, o.member ?? noa, esim ? SKU : COVER, esim ? 'esim' : 'insurance', esim ? 'prv-zzz' : 'prv-yyy', o.state ?? 'charged', (2500n - (o.credit ?? 0n)).toString(), (o.credit ?? 0n).toString(), o.fulfilment ? JSON.stringify(o.fulfilment) : null, o.failureCode ?? null, at, o.market ?? 'IL'],
  );
  return id;
}

const tokenFor = (roles: readonly string[]) => staffFor(db, `staff-${roles.join('-')}`, roles, { key: privateKey, now: T }).then((s) => s.token(T));
const send = (url: string, token?: string) => dispatch(app, { method: 'GET', url: `/v1${url}`, headers: token ? { authorization: `Bearer ${token}` } : {}, rawBody: '', now: T });
const get = async (url: string, roles: readonly string[] = ['support']) => send(url, await tokenFor(roles));

async function page(query = '', roles: readonly string[] = ['support']): Promise<Page> {
  const r = await get(`/admin/addon-orders${query}`, roles);
  expect(r.status).toBe(200);
  return r.body as Page;
}

async function one(id: string, roles: readonly string[] = ['support']): Promise<Body> {
  const r = await get(`/admin/addon-orders/${id}`, roles);
  expect(r.status).toBe(200);
  return r.body as Body;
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

describe('staff reads of add-on orders (T-1839)', () => {
  it('each role reads the list, a staff token without one of them is 403, a member token is refused', async () => {
    const id = await seed();
    const member = (await app.services.tokens.issue({ partyId: await signedUp(app.services.identity, noa), roles: ['member'], deviceId: 'd1' })).accessToken;
    for (const url of ['/admin/addon-orders', `/admin/addon-orders/${id}`]) {
      for (const role of ['support', 'ops', 'finance']) expect((await get(url, [role])).status, `${url} as ${role}`).toBe(200);
      for (const roles of [['admin'], ['compliance'], ['admin', 'compliance']]) {
        const r = await get(url, roles);
        expect(r.status, `${url} as ${roles.join('+')}`).toBe(403);
        expect(r.body).toMatchObject({ code: 'FORBIDDEN' });
        expect(JSON.stringify(r.body)).not.toContain(noa);
      }
      expect((await send(url, member)).status, url).toBe(403);
      expect((await send(url)).status, url).toBe(401);
    }
    expect(ids((await page('', ['compliance', 'ops'])).items)).toEqual([id]);
  });

  it('the filters combine and page without a gap', async () => {
    const want = { state: 'failed', kind: 'esim', memberPartyId: noa };
    const newest: string[] = [];
    for (let i = 0; i < 3; i++) newest.push(await seed({ state: 'failed', at: new Date(T.getTime() - i * 1000) }));
    // More than one page made in one millisecond.
    const together: string[] = [];
    for (let i = 0; i < 100; i++) together.push(await seed({ state: 'failed', at: new Date(T.getTime() - 60_000) }));
    const oldest = await seed({ state: 'failed', at: new Date(T.getTime() - 120_000) });
    // One order that differs in each filter, among the others.
    const otherState = await seed({ state: 'charged', at: new Date(T.getTime() - 60_000) });
    const otherKind = await seed({ state: 'failed', kind: 'insurance', at: new Date(T.getTime() - 60_000) });
    const otherMember = await seed({ state: 'failed', member: dan, at: new Date(T.getTime() - 60_000) });

    const all = await pages(want);
    expect(all.map((p) => p.length)).toEqual([50, 50, 4]);
    expect(ids(all.flat())).toEqual([...newest, ...together.sort().reverse(), oldest]);

    // Each filter alone leaves out the one order that differs in it.
    for (const [key, value, left] of [['state', 'failed', otherState], ['kind', 'esim', otherKind], ['memberPartyId', noa, otherMember]] as const) {
      const got = ids((await pages({ [key]: value })).flat());
      expect(got, key).toHaveLength(106);
      expect(got, key).not.toContain(left);
    }
    expect(ids((await pages()).flat())).toHaveLength(107);
    expect((await page(`?memberPartyId=${uuidv7(T)}`)).items).toEqual([]);
  });

  it('a page of exactly 50 has no cursor', async () => {
    for (let i = 0; i < 50; i++) await seed();
    const p = await page();
    expect(p.items).toHaveLength(50);
    expect(p).not.toHaveProperty('nextCursor');
  });

  it("another market's order is not listed and is 404 by id", async () => {
    const mine = await seed();
    const theirs = await seed({ market: 'US', state: 'fulfilled', fulfilment: { iccid: ICCID } });
    for (const q of ['', `?memberPartyId=${noa}`, '?state=fulfilled']) expect(ids((await page(q, ['finance'])).items), q).not.toContain(theirs);
    expect(ids((await page()).items)).toEqual([mine]);
    for (const id of [theirs, uuidv7(T), 'not-an-id']) {
      const r = await get(`/admin/addon-orders/${id}`, ['finance']);
      expect(r.status, id).toBe(404);
      expect(r.body, id).toMatchObject({ code: 'NOT_FOUND', detail: 'Order not found' });
      expect(JSON.stringify(r.body), id).not.toContain(noa);
    }
  });

  it('one order shows its events in order and its journals', async () => {
    const id = await seed({ state: 'created' });
    await db.query(`insert into addons.addon_order_event (order_id, from_state, to_state, at) values ($1, null, 'created', $2)`, [id, T]);
    const s = app.services;
    await s.accounts.provisionMember(noa);
    const wallet = await s.accounts.memberAccount(noa, 'wallet', 'USD');
    const partner = await s.accounts.systemAccount('partner_settlement', 'USD');
    await s.ledger.post({ idempotencyKey: `load:${id}`, kind: 'load', postings: [{ accountId: partner, currency: 'USD', amountMinor: 2500n }, { accountId: wallet, currency: 'USD', amountMinor: -2500n }] });
    const at = (minutes: number) => new Date(T.getTime() + minutes * 60_000);
    // The times do not rise, so the order of the answer is the order the steps were taken in.
    await s.orders.charge(id, at(3));
    await s.orders.transition(id, 'failed', at(2), { failureCode: 'VENDOR_REFUSED_ZZZ', reason: 'the vendor refused the purchase' });
    await s.orders.refund(id, at(1), 'the eSIM was not delivered');
    const journal = async (key: string) => (await db.query<{ id: string }>('select id::text as id from ledger.journal where idempotency_key = $1', [key])).rows[0]!.id;

    expect(await one(id)).toEqual({
      id,
      memberPartyId: noa,
      sku: SKU,
      kind: 'esim',
      provider: 'prv-zzz',
      quantity: 1,
      state: 'refunded',
      price: { minor: '2500', currency: 'USD' },
      creditApplied: { minor: '0', currency: 'USD' },
      createdAt: T.toISOString(),
      updatedAt: at(1).toISOString(),
      chargeJournalId: await journal(`addon:${id}:charge`),
      refundJournalId: await journal(`addon:${id}:refund`),
      failureCode: 'VENDOR_REFUSED_ZZZ',
      events: [
        { to: 'created', at: T.toISOString() },
        { from: 'created', to: 'charged', at: at(3).toISOString() },
        { from: 'charged', to: 'failed', reason: 'the vendor refused the purchase', at: at(2).toISOString() },
        { from: 'failed', to: 'refunded', reason: 'the eSIM was not delivered', at: at(1).toISOString() },
      ],
    });
    expect((await page('', ['finance'])).items[0]).toMatchObject({ id, state: 'refunded', cost: { minor: '1973', currency: 'USD' } });
    expect((await page()).items[0]).not.toHaveProperty('events');
    // Another order's events stay with it.
    expect((await one(await seed()))['events']).toEqual([]);
  });

  it('the activation code and the install link never appear in either answer, asserted over the whole body', async () => {
    const id = await seed({ state: 'fulfilled', credit: 500n, fulfilment: { iccid: ICCID, lpa: LPA, installUrl: INSTALL, note: 'vendor-internal-note' } });
    const cover = await seed({ kind: 'insurance', state: 'fulfilled', fulfilment: { policyId: 'pol-zzz', certificateUrl: 'https://certificate.example/zzz' } });
    for (const role of ['support', 'ops', 'finance']) {
      const list = await page('', [role]);
      const detail = await one(id, [role]);
      const insured = await one(cover, [role]);
      const whole = JSON.stringify([list, detail, insured]);
      for (const hidden of [ICCID, LPA, 'ACTIVATE-ME', 'smdp.example', INSTALL, 'abc123', 'vendor-internal-note', 'pol-zzz', 'certificate.example', 'key-', NAME, 'Examplestein', PHONE]) expect(whole, `${role}: ${hidden}`).not.toContain(hidden);
      expect(whole).not.toMatch(/"(lpa|installUrl|iccid|fulfilment|activation\w*|name|phone|email|idempotencyKey)"/i);
      expect(detail).toMatchObject({ memberPartyId: noa, iccidLast4: '4821', price: { minor: '2000', currency: 'USD' }, creditApplied: { minor: '500', currency: 'USD' } });
      expect(list.items.find((i) => i['id'] === id)).toMatchObject({ memberPartyId: noa, iccidLast4: '4821' });
      expect(insured).not.toHaveProperty('iccidLast4');
    }
  });

  it('cost appears for finance and for nobody else', async () => {
    const id = await seed({ state: 'fulfilled', fulfilment: { iccid: ICCID } });
    const cost = { minor: '1973', currency: 'USD' };
    for (const roles of [['support'], ['ops'], ['support', 'ops'], ['ops', 'compliance', 'admin']]) {
      const bodies = [await page('', roles), await one(id, roles)];
      expect(JSON.stringify(bodies), roles.join('+')).not.toMatch(/"(cost|margin|listPrice)|"1973"/i);
      expect(bodies[1]).toMatchObject({ price: { minor: '2500', currency: 'USD' }, creditApplied: { minor: '0', currency: 'USD' } });
    }
    for (const roles of [['finance'], ['support', 'finance']]) {
      expect((await page('', roles)).items[0], roles.join('+')).toMatchObject({ cost });
      expect(await one(id, roles), roles.join('+')).toMatchObject({ cost });
    }
  });

  it('the vendor order id is absent for support', async () => {
    const id = await seed({ state: 'fulfilled', fulfilment: { iccid: ICCID } });
    await linkRef(db, { entityType: 'addon_order', entityId: id, provider: 'prv-zzz', externalId: 'vnd-order-zzz' });
    for (const roles of [['support'], ['support', 'compliance']]) {
      const bodies = [await page('', roles), await one(id, roles)];
      expect(JSON.stringify(bodies), roles.join('+')).not.toMatch(/vnd-order-zzz|vendorOrderId/);
    }
    for (const roles of [['ops'], ['finance'], ['support', 'ops']]) {
      expect(await one(id, roles), roles.join('+')).toMatchObject({ vendorOrderId: 'vnd-order-zzz' });
      // It is answered on the one-order read alone.
      expect(JSON.stringify(await page('', roles))).not.toContain('vnd-order-zzz');
    }
    expect(await one(await seed(), ['finance'])).not.toHaveProperty('vendorOrderId');
  });

  it('an unknown state is VALIDATION_FAILED', async () => {
    await seed();
    const forged = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
    for (const q of ['state=paid', 'state=', 'state=FAILED', 'kind=flights', 'kind=', 'memberPartyId=x', 'memberPartyId=', 'cursor=nonsense', `cursor=${forged({ at: 'yesterday', id: uuidv7(T) })}`, `cursor=${forged({ at: '+275760-09-13T00:00:00.000Z', id: uuidv7(T) })}`, `cursor=${forged({ at: T.toISOString(), id: 'x' })}`]) {
      const r = await get(`/admin/addon-orders?${q}`);
      expect(r.status, q).toBe(422);
      expect(r.body, q).toMatchObject({ code: 'VALIDATION_FAILED' });
    }
    for (const state of ['created', 'charged', 'fulfilling', 'fulfilled', 'failed', 'refunded']) expect((await get(`/admin/addon-orders?state=${state}`)).status, state).toBe(200);
    for (const kind of ['esim', 'insurance', 'concierge']) expect((await get(`/admin/addon-orders?kind=${kind}`)).status, kind).toBe(200);
  });

  it('an order with an unknown outcome names its case', async () => {
    const id = await seed({ state: 'fulfilling' });
    const quiet = await seed({ state: 'fulfilling' });
    expect(await one(id)).not.toHaveProperty('caseId');
    expect(await one(id)).not.toHaveProperty('attemptedAt');
    const attemptedAt = '2026-11-10T08:30:00.000Z';
    await putMarker(db, { kind: 'addon_purchase_attempt', subjectId: id, value: attemptedAt });
    const open = async (kind: typeof ADDON_FULFILMENT_UNKNOWN_CASE | typeof ADDON_REFUND_CLOSED_CASE, at: Date) => {
      const caseId = uuidv7(at);
      expect(await openCase(db, { id: caseId, kind, dedupeKey: `${kind}:${id}`, severity: 'high', payload: { orderId: id }, now: at })).toBe(true);
      return caseId;
    };
    const unknownCase = await open(ADDON_FULFILMENT_UNKNOWN_CASE, T);
    expect(await one(id)).toMatchObject({ state: 'fulfilling', attemptedAt, caseId: unknownCase });
    await db.query(`update ops.case set status = 'investigating' where id = $1`, [unknownCase]);
    expect(await one(id)).toMatchObject({ caseId: unknownCase });
    expect(await one(quiet)).not.toHaveProperty('caseId');
    // A decided case is not an open one; a later case of the order is.
    await db.query(`update ops.case set status = 'resolved' where id = $1`, [unknownCase]);
    expect(await one(id)).not.toHaveProperty('caseId');
    const closedCase = await open(ADDON_REFUND_CLOSED_CASE, new Date(T.getTime() + 1000));
    expect(await one(id)).toMatchObject({ caseId: closedCase });
  });
});
