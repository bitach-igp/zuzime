// TST-MKT-001, TST-ADM-005, TST-ESIM-001 (T-1840, REQ-MKT-001, REQ-ADM-005): two finance members settle an eSIM order whose purchase outcome
// is unknown, over dispatch(app) on PGlite with the real migrations. Money is asserted on the ledger: what the wallet holds and which journals
// carry the order's keys.
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { money, uuidv7 } from '@zuz/domain';
import { SIM_OTP_CODE, SimPasskeyDevice } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { ADDON_FULFILMENT_UNKNOWN_CASE, ADDON_REFUND_CLOSED_CASE } from '../addons/orders.ts';
import { createApp, type App } from '../app.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { openCase } from '../ops/cases.ts';
import { linkRef, refOf } from '../ops/external-ref.ts';
import { putMarker } from '../ops/workflow-marker.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { staffFor, type TestStaff } from '../test-staff.ts';
import { approveOwn } from '../test-approvals.ts';

const T = new Date('2026-11-10T09:00:00Z');
const SKU = 'esim:airalo:IL-10GB-30D';
const COVER = 'insurance:cover-genius:gadget';
const ICCID = '8997200000000004821';
const LPA = 'LPA:1$smdp.example$MATCH-9Q7X';
const SECRET = 'MATCH-9Q7X';
const NOTE = "Read on the vendor's order list";

type Body = Record<string, unknown>;
type Res = { status: number; body?: unknown };

let db: TestDatabase;
let app: App;
let finA: TestStaff;
let finB: TestStaff;
let ops: TestStaff;
let support: TestStaff;
let staffKey: CryptoKey;
let phones = 0;
let serial = 0;

beforeAll(async () => {
  db = await createTestDatabase();
  const pair = await generateKeyPair('ES256');
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' };
  const flags = new StaticFlags(undefined, { 'wallet.enabled': true, 'esim.airalo': true, 'insurance.coverGenius': true });
  app = createApp({ db, registry: new SimulatorHost().registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', staffJwks: [jwk], clock: () => T, flags });
  const staff = (label: string, roles: string[]) => staffFor(db, label, roles, { key: pair.privateKey, now: T });
  staffKey = pair.privateKey;
  finA = await staff('finance-a', ['finance']);
  finB = await staff('finance-b', ['finance']);
  ops = await staff('ops-1', ['ops']);
  support = await staff('support-1', ['support']);
  await app.services.plans.ensurePlan('club', 'Club');
  await app.services.plans.createVersion({ planCode: 'club', price: money(4_900n, 'USD'), termMonths: 10, entitlements: { 'esim.dataGb': { limit: '5', unit: 'gb', period: 'month' } }, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
  await db.query(
    `insert into addons.catalogue_item (sku, kind, provider, vendor_sku, title, attributes, cost_minor, price_minor, currency, synced_at) values
      ($1, 'esim', 'airalo', 'IL-10GB-30D', 'Israel 10 GB', '{"dataGb": 10}', 3200, 3999, 'USD', now()),
      ($2, 'insurance', 'cover-genius', 'gadget', 'Gadget cover', '{}', 400, 499, 'USD', now())`,
    [SKU, COVER],
  );
}, 60_000);
afterAll(async () => db.close());
afterEach(() => vi.restoreAllMocks());

interface Member {
  partyId: string;
  access: string;
  wallet: string;
}

/** A signed-in member with $100.00 in the wallet and the plan's eSIM credit. */
async function member(): Promise<Member> {
  const s = app.services;
  const deviceId = `phone-${++phones}`;
  const started = await s.otp.start({ phone: `+9725010${String(phones).padStart(5, '0')}`, locale: 'he' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const session = { otpSessionToken: verified.otpSessionToken!, deviceId, deviceName: deviceId };
  const first = await s.passkeys.register(session);
  const access = (await s.passkeys.register({ ...session, response: await device.register(first.options!) })).tokens!.accessToken;
  const partyId = (await s.tokens.verifyAccess(access)).partyId;
  await s.accounts.provisionMember(partyId);
  const wallet = await s.accounts.memberAccount(partyId, 'wallet', 'USD');
  const partner = await s.accounts.systemAccount('partner_settlement', 'USD');
  await s.ledger.post({ idempotencyKey: `fund:${partyId}`, kind: 'load', postings: [{ accountId: partner, currency: 'USD', amountMinor: 10_000n }, { accountId: wallet, currency: 'USD', amountMinor: -10_000n }] });
  await s.memberships.create({ idempotencyKey: `m:${partyId}`, memberPartyId: partyId, funderPartyId: uuidv7(), funderEmail: 'funder@example.com', planCode: 'club' }, T);
  return { partyId, access, wallet };
}

async function charged(m: Member, sku = SKU): Promise<string> {
  const membership = await app.services.memberships.forMember(m.partyId);
  return (await app.services.orders.create({ idempotencyKey: `k-${uuidv7()}`, memberPartyId: m.partyId, membership, sku, disclosuresAcknowledged: true }, T)).id;
}

/** What the fulfilment job leaves when a purchase has no known outcome: `fulfilling`, the marker, and the open case. */
async function unknown(m?: Member): Promise<{ id: string; member: Member }> {
  const who = m ?? (await member());
  const id = await charged(who);
  await app.services.orders.transition(id, 'fulfilling', T);
  await putMarker(db, { kind: 'addon_purchase_attempt', subjectId: id, value: T.toISOString() });
  await openCase(db, { kind: ADDON_FULFILMENT_UNKNOWN_CASE, dedupeKey: `${ADDON_FULFILMENT_UNKNOWN_CASE}:${id}`, severity: 'high', payload: { orderId: id, provider: 'airalo', vendorSku: 'IL-10GB-30D', attemptedAt: T.toISOString() }, now: T });
  return { id, member: who };
}

const notPurchased = () => ({ outcome: 'not_purchased', note: NOTE });
/** Evidence of a purchase whose vendor order id and ICCID no other order has. */
const purchased = (extra: Body = {}) => {
  const n = ++serial;
  return { outcome: 'purchased', note: NOTE, vendorOrderId: `vnd-order-${n}`, iccid: `89972000000001${String(n).padStart(5, '0')}`, lpa: LPA, ...extra };
};

interface Sent {
  who?: TestStaff;
  key?: string | undefined;
  stepUp?: boolean;
}

async function post(url: string, body: unknown, o: Sent = {}, at = T): Promise<Res> {
  const who = o.who ?? finA;
  const headers: Record<string, string> = { authorization: `Bearer ${await who.token(at)}` };
  if (o.stepUp !== false) headers['x-step-up'] = await who.stepUp(app.services.identity, at);
  if (!('key' in o) || o.key !== undefined) headers['idempotency-key'] = o.key ?? `idem-${uuidv7()}`;
  return dispatch(app, { method: 'POST', url: `/v1${url}`, headers, rawBody: JSON.stringify(body), now: at });
}
/** The proposal last made for each order: what a decision names. */
const made = new Map<string, string>();
async function propose(id: string, body: unknown, o: Sent = {}): Promise<Res> {
  const r = await post(`/admin/addon-orders/${id}/resolution`, body, o);
  if (r.status === 201) made.set(id, bodyOf(r)['id'] as string);
  return r;
}
const named = (id: string): string => made.get(id) ?? uuidv7();
const approve = (id: string, o: Sent = {}, proposalId: unknown = named(id)) => post(`/admin/addon-orders/${id}/resolution/approve`, { proposalId }, { who: finB, ...o });
const reject = (id: string, o: Sent = {}, reason = 'Not what the vendor list shows', proposalId: unknown = named(id)) => post(`/admin/addon-orders/${id}/resolution/reject`, { proposalId, reason }, { who: finB, ...o });
/** The staff read of one order. */
async function read(id: string, who: TestStaff = finB): Promise<Body> {
  const r = await dispatch(app, { method: 'GET', url: `/v1/admin/addon-orders/${id}`, headers: { authorization: `Bearer ${await who.token(T)}` }, rawBody: '', now: T });
  expect(r.status).toBe(200);
  return r.body as Body;
}

const bodyOf = (r: Res) => r.body as Body;
const answer = (r: Res) => [r.status, bodyOf(r)['code']];
const CONFLICT = [409, 'IDEMPOTENCY_CONFLICT'];
const FORBIDDEN = [403, 'FORBIDDEN'];
const INVALID = [422, 'VALIDATION_FAILED'];

const stateOf = async (id: string) => (await app.services.orders.get(id))!.state;
const walletOf = async (m: Member) => -(await app.services.ledger.balance(m.wallet, 'USD'));
const journalsOf = async (id: string) => (await db.query<{ k: string }>('select idempotency_key as k from ledger.journal where idempotency_key like $1 order by idempotency_key', [`addon:${id}:%`])).rows.map((r) => r.k.split(':')[2]);
const creditUsed = async (m: Member) => (await db.query<{ n: string }>(`select coalesce(sum(u.used), 0)::text as n from billing.entitlement_usage u join billing.membership s on s.id = u.membership_id where s.member_party_id = $1`, [m.partyId])).rows[0]!.n;
const caseOf = async (id: string, kind = ADDON_FULFILMENT_UNKNOWN_CASE) => (await db.query<{ id: string; status: string; decided_by: string | null; resolution: string | null }>('select id, status, decided_by, resolution from ops.case where dedupe_key = $1', [`${kind}:${id}`])).rows[0];
const requestsOf = async (id: string) => (await db.query<{ status: string; n: number }>(`select r.status, (select count(*)::int from ops.approval_decision d where d.request_id = r.id) as n from ops.approval_request r where r.kind = 'addon_resolution' and r.payload->>'orderId' = $1 order by r.status`, [id])).rows;
const auditOf = async (id: string) => (await db.query<{ action: string; actor_id: string; payload: Body }>('select action, actor_id, payload from audit.entry where subject = $1 order by seq', [`addon_order:${id}`])).rows;

describe('the vendor did not sell it (REQ-MKT-001)', () => {
  it('not_purchased, approved by a second finance member, refunds once and restores the credit', async () => {
    const m = await member();
    const before = await walletOf(m);
    const { id } = await unknown(m);
    expect(await walletOf(m)).toBeLessThan(before);
    expect(await creditUsed(m)).not.toBe('0');
    const proposed = await propose(id, notPurchased());
    expect(proposed.status).toBe(201);
    expect(proposed.body).toMatchObject({ orderId: id, outcome: 'not_purchased', note: NOTE, status: 'awaiting_second_approval', approvals: 1, required: 2, orderState: 'fulfilling' });
    // A proposal alone moves nothing.
    expect([await stateOf(id), await journalsOf(id)]).toEqual(['fulfilling', ['charge']]);
    const approved = await approve(id);
    expect(approved.status).toBe(200);
    expect(approved.body).toMatchObject({ orderId: id, status: 'approved', approvals: 2, orderState: 'refunded' });
    expect([await stateOf(id), await walletOf(m), await creditUsed(m)]).toEqual(['refunded', before, '0']);
    expect(await journalsOf(id)).toEqual(['charge', 'refund']);
  });

  it('a refund to a closed account follows T-1832', async () => {
    const { id, member: m } = await unknown();
    const held = await walletOf(m);
    await propose(id, notPurchased());
    await db.query(`insert into identity.user_account (party_id, phone_index, phone_sealed, status, created_at) values ($1, $2, $3, 'closed', $4)`, [m.partyId, randomBytes(32), randomBytes(16), T]);
    const approved = await approve(id);
    expect([approved.status, bodyOf(approved)['orderState']]).toEqual([200, 'failed']);
    expect([await stateOf(id), await walletOf(m), await journalsOf(id)]).toEqual(['failed', held, ['charge']]);
    expect((await caseOf(id, ADDON_REFUND_CLOSED_CASE))?.status).toBe('open');
    expect((await caseOf(id))?.status).toBe('resolved');
  });

  it('a repeated approval finishes a refund that was interrupted, once', async () => {
    const { id, member: m } = await unknown();
    const held = await walletOf(m);
    await propose(id, notPurchased());
    vi.spyOn(app.services.orders, 'refund').mockRejectedValueOnce(new Error('stopped'));
    expect((await approve(id)).status).toBe(500);
    expect([await stateOf(id), await walletOf(m), (await caseOf(id))?.status]).toEqual(['failed', held, 'resolved']);
    const again = await approve(id);
    expect([again.status, bodyOf(again)['orderState']]).toEqual([200, 'refunded']);
    expect(await walletOf(m)).toBeGreaterThan(held);
    expect(await journalsOf(id)).toEqual(['charge', 'refund']);
  });
});

describe('a finance approval counts while its approver is finance (T-2124, TST-ADM-005)', () => {
  it.each([['not_purchased', notPurchased, 'refunded', ['charge', 'refund']], ['purchased', () => purchased(), 'fulfilled', ['charge']]] as const)('%s, the proposer no longer finance: the second approval moves nothing and a third completes it', async (_outcome, asked, state, journals) => {
    const { id } = await unknown();
    await propose(id, asked());
    const [mine] = (await db.query<{ id: string }>(`update identity.staff_role set revoked_at = $2 where staff_id = (select requested_by from ops.approval_request where id = $1) and revoked_at is null returning id::text as id`, [named(id), T])).rows;
    try {
      const second = await approve(id);
      expect([second.status, bodyOf(second)['status'], bodyOf(second)['orderState']]).toEqual([200, 'awaiting_second_approval', 'fulfilling']);
      expect([await journalsOf(id), (await caseOf(id))?.status]).toEqual([['charge'], 'open']);
      const finC = await staffFor(db, `finance-c-${uuidv7()}`, ['finance'], { key: staffKey, now: T });
      const third = await approve(id, { who: finC });
      expect([third.status, bodyOf(third)['status'], bodyOf(third)['orderState']]).toEqual([200, 'approved', state]);
      expect(await journalsOf(id)).toEqual(journals);
    } finally {
      await db.query('update identity.staff_role set revoked_at = null where id = $1', [mine!.id]);
    }
  });
});

describe('the vendor sold it (REQ-ESIM-001)', () => {
  it('purchased, approved, ends fulfilled and the member can read the eSIM', async () => {
    const { id, member: m } = await unknown();
    const held = await walletOf(m);
    const evidence = purchased();
    const proposed = await propose(id, evidence);
    expect(proposed.status).toBe(201);
    expect(proposed.body).toMatchObject({ outcome: 'purchased', vendorOrderId: evidence.vendorOrderId, iccidLast4: evidence.iccid.slice(-4) });
    expect(await refOf(db, 'addon_order', id, 'airalo')).toBeUndefined();
    const approved = await approve(id);
    expect([approved.status, bodyOf(approved)['orderState']]).toEqual([200, 'fulfilled']);
    expect(await refOf(db, 'addon_order', id, 'airalo')).toBe(evidence.vendorOrderId);
    expect([await walletOf(m), await journalsOf(id)]).toEqual([held, ['charge']]);
    const read = await dispatch(app, { method: 'GET', url: `/v1/addon-orders/${id}`, headers: { authorization: `Bearer ${m.access}` }, rawBody: '', now: T });
    expect(read.body).toMatchObject({ state: 'fulfilled', fulfilment: { iccid: evidence.iccid, lpa: LPA } });
  });

  it('a malformed iccid or activation code is VALIDATION_FAILED', async () => {
    const { id } = await unknown();
    const bad: Body[] = [
      { iccid: '1234567890123456789' },
      { iccid: '89972' },
      { iccid: `${ICCID}x` },
      { iccid: undefined },
      { lpa: 'smdp.example$MATCH' },
      { lpa: 'LPA:1$smdp.example' },
      { lpa: 'LPA:1$smdp example$MATCH' },
      { lpa: undefined },
      { vendorOrderId: '' },
      { vendorOrderId: 'two words' },
      { note: '  ' },
      { note: 'x'.repeat(501) },
      { note: `The code is ${LPA}` },
      { note: `The code ends ${SECRET}` },
      { outcome: 'maybe' },
    ];
    for (const wrong of bad) expect(answer(await propose(id, purchased(wrong))), JSON.stringify(wrong)).toEqual(INVALID);
    for (const wrong of [{ iccid: ICCID }, { lpa: LPA }, { vendorOrderId: 'vnd-1' }, { note: undefined }, { note: `Code ${LPA}` }]) expect(answer(await propose(id, { ...notPurchased(), ...wrong })), JSON.stringify(wrong)).toEqual(INVALID);
    expect(await requestsOf(id)).toEqual([]);
  });

  it('a note or a reason never carries an ICCID, however its digits are spaced', async () => {
    const { id } = await unknown();
    const quoted = [
      '8997200000000004821',
      '89972000000000048213',
      '899720000000000048',
      '8997 2000 0000 0004 821',
      '8997-2000-0000-0004-821',
      '89 - 97 2000\u00a00000\n0004821',
      '8997\u20132000\u20130000\u20130004\u2013821',
      '1234567890123456789',
    ];
    for (const digits of quoted) {
      for (const body of [notPurchased(), purchased()]) {
        const r = await propose(id, { ...body, note: `Seen as ICCID ${digits}.` });
        expect(answer(r), JSON.stringify(digits)).toEqual(INVALID);
        expect(JSON.stringify(r.body).replace(/[^0-9]/g, ''), 'the refusal quotes nothing back').not.toContain(digits.replace(/[^0-9]/g, ''));
      }
    }
    expect([await requestsOf(id), await auditOf(id)]).toEqual([[], []]);
    // Order numbers, dates and runs too short to be one stay.
    const plain = 'Vendor order 48213 of 2026-11-10 14:32, ref 89-4471, run 89972000000000048, id 123456789012345678';
    expect((await propose(id, { ...notPurchased(), note: plain })).status).toBe(201);
    for (const digits of quoted) expect(answer(await reject(id, {}, `Not ${digits}`)), JSON.stringify(digits)).toEqual(INVALID);
    expect([await requestsOf(id), (await auditOf(id)).map((e) => e.action)]).toEqual([[{ status: 'awaiting_second_approval', n: 1 }], ['addon_resolution.propose']]);
    expect((await reject(id, {}, 'Order 48213 is another one')).status).toBe(200);
  });

  it('a vendor order id is never an ICCID; one of another shape passes', async () => {
    const { id } = await unknown();
    for (const vendorOrderId of ['899720000000000048', '8997200000000004821', '8997200000000000482135', '8997-2000-0000-0004-821', '89-97200000000-0004821', '8997 2000 0000 0004 821']) {
      const r = await propose(id, purchased({ vendorOrderId }));
      expect(answer(r), vendorOrderId).toEqual(INVALID);
      expect(JSON.stringify(r.body).replace(/[^0-9]/g, ''), 'the refusal quotes nothing back').not.toContain(vendorOrderId.replace(/[^0-9]/g, ''));
    }
    expect([await requestsOf(id), await auditOf(id)]).toEqual([[], []]);
    // Too short, too long, not starting 89, or not digits alone.
    for (const vendorOrderId of ['89972000000000048', '89972000000000004821356', '1234567890123456789', 'AL-8997200000000004821', '8997200000000004821.1', '48213']) {
      const order = (await unknown()).id;
      expect((await propose(order, purchased({ vendorOrderId }))).status, vendorOrderId).toBe(201);
    }
  });

  it('an ICCID or a vendor order id already on another order is refused', async () => {
    const taken = purchased();
    const other = (await unknown()).id;
    await propose(other, taken);
    expect((await approve(other)).status).toBe(200);
    const { id } = await unknown();
    expect(answer(await propose(id, purchased({ iccid: taken.iccid })))).toEqual(CONFLICT);
    expect(answer(await propose(id, purchased({ vendorOrderId: taken.vendorOrderId })))).toEqual(CONFLICT);
    expect(await requestsOf(id)).toEqual([]);

    // Taken between the proposal and the approval: refused there too, and the decision does not stand.
    const later = purchased();
    await propose(id, later);
    await linkRef(db, { entityType: 'addon_order', entityId: uuidv7(), provider: 'airalo', externalId: later.vendorOrderId });
    expect(answer(await approve(id))).toEqual(CONFLICT);
    expect([await stateOf(id), (await caseOf(id))?.status, await requestsOf(id)]).toEqual(['fulfilling', 'open', [{ status: 'awaiting_second_approval', n: 1 }]]);

    // An order linked to another vendor order id is not fulfilled under this one.
    const linked = (await unknown()).id;
    await propose(linked, purchased());
    await linkRef(db, { entityType: 'addon_order', entityId: linked, provider: 'airalo', externalId: 'vnd-order-earlier' });
    expect(answer(await approve(linked))).toEqual(CONFLICT);
    expect([await stateOf(linked), (await caseOf(linked))?.status]).toEqual(['fulfilling', 'open']);

    const third = (await unknown()).id;
    const shared = purchased();
    const fourth = (await unknown()).id;
    await propose(third, shared);
    await propose(fourth, purchased({ iccid: shared.iccid }));
    expect((await approve(third)).status).toBe(200);
    expect(answer(await approve(fourth))).toEqual(CONFLICT);
    expect(await stateOf(fourth)).toBe('fulfilling');
  });
});

describe('two finance members, a step-up, one open proposal (REQ-ADM-005)', () => {
  it('the proposer cannot approve', async () => {
    const { id } = await unknown();
    await propose(id, notPurchased());
    expect(answer(await approve(id, { who: finA }))).toEqual(FORBIDDEN);
    expect(answer(await reject(id, { who: finA }))).toEqual(FORBIDDEN);
    expect([await stateOf(id), await journalsOf(id), await requestsOf(id)]).toEqual(['fulfilling', ['charge'], [{ status: 'awaiting_second_approval', n: 1 }]]);
  });

  it('ops and support can do neither', async () => {
    const { id } = await unknown();
    for (const who of [ops, support]) expect(answer(await propose(id, notPurchased(), { who }))).toEqual(FORBIDDEN);
    expect(await requestsOf(id)).toEqual([]);
    await propose(id, notPurchased());
    for (const who of [ops, support]) {
      expect(answer(await approve(id, { who }))).toEqual(FORBIDDEN);
      expect(answer(await reject(id, { who }))).toEqual(FORBIDDEN);
    }
    expect([await stateOf(id), await requestsOf(id)]).toEqual(['fulfilling', [{ status: 'awaiting_second_approval', n: 1 }]]);
    // An approved request is completed by finance alone too.
    await approve(id);
    for (const who of [ops, support, finA]) expect(answer(await approve(id, { who }))).toEqual(FORBIDDEN);
  });

  it('without step-up it is 401', async () => {
    const { id } = await unknown();
    const required = [401, 'STEP_UP_REQUIRED'];
    expect(answer(await propose(id, notPurchased(), { stepUp: false }))).toEqual(required);
    await propose(id, notPurchased());
    expect(answer(await approve(id, { stepUp: false }))).toEqual(required);
    expect(answer(await reject(id, { stepUp: false }))).toEqual(required);
    expect([await stateOf(id), await requestsOf(id)]).toEqual(['fulfilling', [{ status: 'awaiting_second_approval', n: 1 }]]);
  });

  it('each of the three calls needs an Idempotency-Key, and a rejection needs a reason', async () => {
    const { id } = await unknown();
    expect(answer(await propose(id, notPurchased(), { key: undefined }))).toEqual(INVALID);
    await propose(id, notPurchased());
    expect(answer(await approve(id, { key: undefined }))).toEqual(INVALID);
    expect(answer(await reject(id, { key: undefined }))).toEqual(INVALID);
    expect(answer(await reject(id, {}, '  '))).toEqual(INVALID);
    expect(answer(await reject(id, {}, `no, ${LPA}`))).toEqual(INVALID);
    expect(await requestsOf(id)).toEqual([{ status: 'awaiting_second_approval', n: 1 }]);
  });

  it('a proposal repeated with its key is the same request; the key names nothing else', async () => {
    const { id } = await unknown();
    const evidence = purchased();
    const key = `idem-${uuidv7()}`;
    const first = await propose(id, evidence, { key });
    const again = await propose(id, evidence, { key });
    expect([again.status, again.body]).toEqual([201, first.body]);
    for (const other of [{ ...evidence, lpa: 'LPA:1$smdp.example$OTHER' }, { ...evidence, note: 'another note' }, notPurchased()]) expect(answer(await propose(id, other, { key }))).toEqual(CONFLICT);
    expect(answer(await propose(id, evidence, { key, who: finB }))).toEqual(CONFLICT);
    expect(answer(await propose((await unknown()).id, evidence, { key }))).toEqual(CONFLICT);
    expect((await auditOf(id)).map((e) => e.action)).toEqual(['addon_resolution.propose']);
  });

  it('a second proposal while one is open is refused', async () => {
    const { id } = await unknown();
    await propose(id, notPurchased());
    expect(answer(await propose(id, notPurchased()))).toEqual(CONFLICT);
    expect(answer(await propose(id, purchased(), { who: finB }))).toEqual(CONFLICT);
    expect(await requestsOf(id)).toEqual([{ status: 'awaiting_second_approval', n: 1 }]);
    // One past its time cannot be approved, and does not hold the order.
    await db.query(`update ops.approval_request set expires_at = $2 where kind = 'addon_resolution' and payload->>'orderId' = $1`, [id, T]);
    expect(answer(await approve(id))).toEqual(CONFLICT);
    expect(await stateOf(id)).toBe('fulfilling');
    await db.query(`update ops.approval_request set status = 'awaiting_second_approval' where kind = 'addon_resolution' and payload->>'orderId' = $1`, [id]);
    expect((await propose(id, notPurchased())).status).toBe(201);
    expect((await requestsOf(id)).map((r) => r.status)).toEqual(['awaiting_second_approval', 'expired']);
  });

  it('the order read answers the open proposal as it is stored, and never the activation code', async () => {
    const { id } = await unknown();
    expect(await read(id)).not.toHaveProperty('proposal');
    const evidence = purchased();
    const proposed = bodyOf(await propose(id, evidence));
    const stored = { id: proposed['id'], outcome: 'purchased', note: NOTE, iccidLast4: evidence.iccid.slice(-4), requestedBy: proposed['requestedBy'], requestedAt: T.toISOString(), expiresAt: proposed['expiresAt'] };
    for (const who of [finA, finB, ops]) expect((await read(id, who))['proposal']).toEqual({ ...stored, vendorOrderId: evidence.vendorOrderId });
    // The vendor's order id is for those who search the vendor's list, as on the order itself, and so is the note, which may quote it.
    const { note: _note, ...unsearched } = stored;
    expect((await read(id, support))['proposal']).toEqual(unsearched);
    const whole = JSON.stringify(await read(id));
    for (const secret of [SECRET, 'LPA:', evidence.iccid, 'sealed']) expect(whole).not.toContain(secret);
    await reject(id);
    expect(await read(id)).not.toHaveProperty('proposal');
    await propose(id, notPurchased());
    expect((await read(id))['proposal']).toMatchObject({ id: made.get(id), outcome: 'not_purchased', note: NOTE });
    expect((await read(id))['proposal']).not.toHaveProperty('iccidLast4');
    await db.query(`update ops.approval_request set expires_at = $2 where id = $1`, [made.get(id), T]);
    expect(await read(id)).not.toHaveProperty('proposal');
    await propose(id, notPurchased());
    await approve(id);
    expect(await read(id)).not.toHaveProperty('proposal');
  });

  it('a replaced proposal cannot be approved or rejected in place of the open one', async () => {
    const { id, member: m } = await unknown();
    const held = await walletOf(m);
    await propose(id, notPurchased());
    const first = made.get(id)!;
    await reject(id);
    await propose(id, purchased());
    for (const decision of [await approve(id, {}, first), await reject(id, {}, 'Stale page', first)]) expect(answer(decision)).toEqual(CONFLICT);
    expect([await stateOf(id), await walletOf(m), await journalsOf(id), (await read(id))['proposal']]).toEqual(['fulfilling', held, ['charge'], expect.objectContaining({ id: made.get(id), outcome: 'purchased' })]);
    // The same when the replaced one ran out of time.
    const second = made.get(id)!;
    await db.query(`update ops.approval_request set expires_at = $2 where id = $1`, [second, T]);
    await propose(id, notPurchased());
    expect(answer(await approve(id, {}, second))).toEqual(CONFLICT);
    expect([await stateOf(id), await walletOf(m)]).toEqual(['fulfilling', held]);
    expect((await approve(id)).status).toBe(200);
    expect(await stateOf(id)).toBe('refunded');
    // A decided order still answers each proposal for itself: the older ones stay refused.
    expect(answer(await approve(id, {}, first))).toEqual(CONFLICT);
  });

  it('approve and reject name a proposal of this order', async () => {
    const { id } = await unknown();
    const other = (await unknown()).id;
    await propose(id, notPurchased());
    await propose(other, notPurchased());
    // The body itself, so that "no proposalId" is sent as none.
    for (const bad of [{}, { proposalId: '' }, { proposalId: 'not-an-id' }, { proposalId: 7 }]) {
      for (const decision of ['approve', 'reject']) expect(answer(await post(`/admin/addon-orders/${id}/resolution/${decision}`, { ...bad, reason: 'Why' }, { who: finB })), `${decision} ${JSON.stringify(bad)}`).toEqual(INVALID);
    }
    for (const foreign of [made.get(other), uuidv7()]) {
      expect(answer(await approve(id, {}, foreign))).toEqual([404, 'NOT_FOUND']);
      expect(answer(await reject(id, {}, 'Why', foreign))).toEqual([404, 'NOT_FOUND']);
    }
    for (const order of [id, other]) expect([await stateOf(order), await requestsOf(order)]).toEqual(['fulfilling', [{ status: 'awaiting_second_approval', n: 1 }]]);
  });

  it('a rejected proposal changes no order and a new one can be made', async () => {
    const { id, member: m } = await unknown();
    const held = await walletOf(m);
    await propose(id, purchased());
    const rejected = await reject(id);
    expect([rejected.status, bodyOf(rejected)['status'], bodyOf(rejected)['orderState']]).toEqual([200, 'rejected', 'fulfilling']);
    expect([await stateOf(id), await walletOf(m), await journalsOf(id), (await caseOf(id))?.status]).toEqual(['fulfilling', held, ['charge'], 'open']);
    expect(answer(await approve(id))).toEqual(CONFLICT);
    expect((await propose(id, notPurchased())).status).toBe(201);
    expect((await approve(id)).status).toBe(200);
    expect(await stateOf(id)).toBe('refunded');
  });

  it('an order that is not in an unknown outcome is refused', async () => {
    const m = await member();
    const chargedOnly = await charged(m);
    const noCase = await charged(await member());
    await app.services.orders.transition(noCase, 'fulfilling', T);
    const cover = await charged(await member(), COVER);
    await app.services.orders.transition(cover, 'fulfilling', T);
    await openCase(db, { kind: ADDON_FULFILMENT_UNKNOWN_CASE, dedupeKey: `${ADDON_FULFILMENT_UNKNOWN_CASE}:${cover}`, severity: 'high', payload: { orderId: cover }, now: T });
    const decided = (await unknown()).id;
    await db.query(`update ops.case set status = 'dismissed' where dedupe_key = $1`, [`${ADDON_FULFILMENT_UNKNOWN_CASE}:${decided}`]);
    const done = (await unknown()).id;
    await app.services.orders.transition(done, 'fulfilled', T);
    for (const id of [chargedOnly, noCase, cover, decided, done]) expect(answer(await propose(id, notPurchased())), id).toEqual(CONFLICT);
    expect(answer(await propose(uuidv7(), notPurchased()))).toEqual([404, 'NOT_FOUND']);
    expect(answer(await propose('not-an-id', notPurchased()))).toEqual([404, 'NOT_FOUND']);
    const { id } = await unknown();
    expect(answer(await approve(id))).toEqual([404, 'NOT_FOUND']);
    await db.query(`update addons.addon_order set market = 'US' where id = $1`, [id]);
    expect(answer(await propose(id, notPurchased()))).toEqual([404, 'NOT_FOUND']);
  });

  it('an order that moved since the proposal is refused at approval', async () => {
    const { id, member: m } = await unknown();
    await propose(id, notPurchased());
    // The purchase answers late.
    await app.services.orders.transition(id, 'fulfilled', T, { fulfilment: { iccid: '8997200000000999999', lpa: LPA } });
    const held = await walletOf(m);
    expect(answer(await approve(id))).toEqual(CONFLICT);
    expect([await stateOf(id), await walletOf(m), await journalsOf(id), await requestsOf(id)]).toEqual(['fulfilled', held, ['charge'], [{ status: 'awaiting_second_approval', n: 1 }]]);
    // It can still be cleared.
    expect((await reject(id)).status).toBe(200);

    // Nor is it settled once its case is no longer open.
    const closed = (await unknown()).id;
    await propose(closed, notPurchased());
    await db.query(`update ops.case set status = 'dismissed' where dedupe_key = $1`, [`${ADDON_FULFILMENT_UNKNOWN_CASE}:${closed}`]);
    expect(answer(await approve(closed))).toEqual(CONFLICT);
    expect([await stateOf(closed), await journalsOf(closed), await requestsOf(closed)]).toEqual(['fulfilling', ['charge'], [{ status: 'awaiting_second_approval', n: 1 }]]);
  });

  it('approving twice moves nothing more', async () => {
    const { id, member: m } = await unknown();
    await propose(id, notPurchased());
    const first = await approve(id);
    const after = [await walletOf(m), await journalsOf(id), await creditUsed(m), await auditOf(id)];
    const key = `idem-${uuidv7()}`;
    for (const again of [await approve(id, { key }), await approve(id, { key }), await approve(id)]) expect([again.status, again.body]).toEqual([200, first.body]);
    expect([await walletOf(m), await journalsOf(id), await creditUsed(m), await auditOf(id)]).toEqual(after);
    expect(answer(await reject(id))).toEqual(CONFLICT);
    expect(answer(await propose(id, notPurchased()))).toEqual(CONFLICT);
  });
});

describe('the case, the audit and the activation code', () => {
  it('the case is resolved with the order', async () => {
    const { id } = await unknown();
    await propose(id, notPurchased());
    expect((await caseOf(id))?.status).toBe('open');
    await approve(id);
    const c = (await caseOf(id))!;
    expect([c.status, c.decided_by]).toEqual(['resolved', finB.staffId]);
    expect(c.resolution).toContain('not_purchased');
    // Every staff role reads a case, so the note, which may quote the vendor's order id, is not copied to it.
    const seen = await dispatch(app, { method: 'GET', url: `/v1/admin/cases/${c.id}`, headers: { authorization: `Bearer ${await support.token(T)}` }, rawBody: '', now: T });
    expect(seen.status).toBe(200);
    expect(JSON.stringify(seen.body)).not.toContain(NOTE);
    const audit = await auditOf(id);
    expect(audit.map((e) => [e.action, e.payload['orderId'], e.payload['outcome']])).toEqual([
      ['addon_resolution.propose', id, 'not_purchased'],
      ['addon_resolution.approve', id, 'not_purchased'],
    ]);
    expect(audit[0]!.actor_id).not.toBe(audit[1]!.actor_id);
  });

  it('the decision, the move, the case and the audit entry stand or fall together', async () => {
    const { id, member: m } = await unknown();
    const held = await walletOf(m);
    await propose(id, notPurchased());
    vi.spyOn(app.services.audit, 'record').mockRejectedValueOnce(new Error('stopped'));
    expect((await approve(id)).status).toBe(500);
    expect([await stateOf(id), await walletOf(m), (await caseOf(id))?.status, await requestsOf(id)]).toEqual(['fulfilling', held, 'open', [{ status: 'awaiting_second_approval', n: 1 }]]);
    expect((await approve(id)).status).toBe(200);
    expect(await stateOf(id)).toBe('refunded');
  });

  it('the generic case decision does not close an unknown eSIM outcome', async () => {
    const { id } = await unknown();
    const c = (await caseOf(id))!;
    for (const who of [ops, finA]) {
      for (const decision of ['resolved', 'dismissed']) {
        const r = await post(`/admin/cases/${c.id}/decisions`, { decision, note: 'Checked' }, { who });
        expect([...answer(r), bodyOf(r)['reason']], decision).toEqual([...INVALID, 'settle_on_order']);
      }
    }
    expect([(await caseOf(id))?.status, await stateOf(id)]).toEqual(['open', 'fulfilling']);
    // Staff still take it up, and it is still settled on the order.
    expect((await post(`/admin/cases/${c.id}/assign`, {}, { who: ops })).status).toBe(200);
    expect((await propose(id, notPurchased())).status).toBe(201);
    expect((await approve(id)).status).toBe(200);
    expect((await caseOf(id))?.status).toBe('resolved');
  });

  it('the case of an order that a late vendor answer finished is closed by the generic decision', async () => {
    const lateAnswers: [string, (id: string) => Promise<unknown>][] = [
      ['fulfilled', (id) => app.services.orders.transition(id, 'fulfilled', T, { fulfilment: { iccid: `89972000000009${String(++serial).padStart(5, '0')}`, lpa: LPA } })],
      ['failed', (id) => app.services.orders.transition(id, 'failed', T, { failureCode: 'PROVIDER_UNAVAILABLE' })],
      ['refunded', async (id) => {
        await app.services.orders.transition(id, 'failed', T, { failureCode: 'PROVIDER_UNAVAILABLE' });
        await app.services.orders.refund(id, T, 'the vendor refused the purchase');
      }],
    ];
    for (const [state, late] of lateAnswers) {
      for (const decision of ['resolved', 'dismissed']) {
        const { id } = await unknown();
        await late(id);
        const c = (await caseOf(id))!;
        const r = await post(`/admin/cases/${c.id}/decisions`, { decision, note: 'The order finished by itself' }, { who: ops });
        expect([r.status, await stateOf(id), (await caseOf(id))?.status], `${state} ${decision}`).toEqual([200, state, decision]);
      }
    }
  });

  it('no audit entry, answer or log line carries the activation code', async () => {
    const lines: string[] = [];
    const keep = (...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
      return true;
    };
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, level).mockImplementation(keep);
    vi.spyOn(process.stdout, 'write').mockImplementation(keep);
    vi.spyOn(process.stderr, 'write').mockImplementation(keep);
    const { id } = await unknown();
    const other = (await unknown()).id;
    const answers: Res[] = [await propose(id, purchased()), await approve(id, { who: finA }), await reject(id), await propose(id, purchased()), await approve(id), await approve(id), await propose(other, purchased({ iccid: 'bad' }))];
    const stored = await Promise.all(
      ['audit.entry', 'ops.approval_request', 'ops.approval_decision', 'ops.case', 'ops.outbox', 'addons.addon_order_event'].map(async (table) => JSON.stringify((await db.query(`select * from ${table}`)).rows)),
    );
    vi.restoreAllMocks();
    for (const text of [JSON.stringify(answers), lines.join('\n'), ...stored]) {
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain('LPA:1');
    }
    expect(await stateOf(id)).toBe('fulfilled');
  });
});

describe('one person approves their own proposal outside production (T-2322)', () => {
  it('refused where two people are needed; in staging it settles the order, and the audit says so', async () => {
    const { id } = await unknown();
    await propose(id, notPurchased());
    const own = await approveOwn(app, db, () => approve(id, { who: finA }));
    expect(own).toMatchObject({ alone: [403, 403, 403], done: { status: 200 }, audited: ['addon_resolution.approve'] });
    expect(await stateOf(id)).toBe('refunded');
  });
});
