// T-0527 institution payouts over HTTP (TST-PO-001, TST-PO-002, TST-INS-004): the yeshiva's finance staff
// pay out of its own account (T-0613) and list its payouts; over ₪5,000 a second finance member approves,
// never the requester; a rejected payout ends with no journal; replaying an approve is a no-op; another
// institution's staff get 404; the account never goes below zero; the export reads the payout.
import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { money, uuidv7 } from '@zuz/domain';
import { fixedClock, SIM_OTP_CODE, SimPasskeyDevice, type AdvanceableClock, type PayoutSimulator } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { RECOVERY_HOLD_MS } from '../auth/recovery.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import { monthlyExport } from '../institutions/export.ts';
import { McpTokenValidator } from '../mcp/auth.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { decideKyb, verifiedPayoutAccount } from '../test-institution.ts';
import { staffFor } from '../test-staff.ts';
import { runLoad } from '../wallet/loads.ts';
import { runPayout, settleKey } from './service.ts';

let db: TestDatabase;
let app: App;
let host: SimulatorHost;
const NOW = new Date('2026-11-10T09:00:00Z');
const INST = uuidv7(NOW);
const OTHER = uuidv7(NOW);
const IBAN = 'IL620108000000099999999';
const ISSUER = 'https://api.zuz.example';
const CLIENT = 'https://assistant.example/oauth/client.json';
const REDIRECT = 'https://assistant.example/oauth/callback';
const devices = new Map<string, SimPasskeyDevice>();
const staff: Record<'one' | 'two' | 'other', { partyId: string; access: string; stepUp: string }> = { one: { partyId: '', access: '', stepUp: '' }, two: { partyId: '', access: '', stepUp: '' }, other: { partyId: '', access: '', stepUp: '' } };
let memberAccess = '';
let appOff: App;
let staffBearer = '';

type Item = { id: string; state: string; amount: { minor: string }; payee: { name: string; ibanLast4: string }; requestedBy?: { displayName: string }; approvedBy: { displayName: string }[]; requiredApprovals: number; requestedByMe: boolean; coolOffEndsAt?: string; failureCode?: string };

const call = (who: { access: string; stepUp?: string }, method: string, url: string, body?: unknown, key?: string) =>
  dispatch(app, { method, url, headers: { authorization: `Bearer ${who.access}`, ...(who.stepUp !== undefined ? { 'x-step-up': who.stepUp } : {}), ...(key ? { 'idempotency-key': key } : {}) }, rawBody: body === undefined ? '' : JSON.stringify(body), now: NOW });
const pay = (who: { access: string; stepUp: string }, minor: string, key: string, inst = INST) => call(who, 'POST', `/v1/institutions/${inst}/payouts`, { amount: { minor, currency: 'ILS' }, reference: 'roof repair' }, key);
const list = async (who: { access: string }, query = '') => (await call(who, 'GET', `/v1/institutions/${INST}/payouts${query}`)).body as { items: Item[]; nextCursor?: string; available: { minor: string } };
const sim = () => host.simulators.payout as PayoutSimulator;
const hook = (w: { headers: Record<string, string>; rawBody: string }) => dispatch(app, { method: 'POST', url: '/v1/hooks/payout', headers: w.headers, rawBody: w.rawBody, now: NOW });
const vendorPayoutOf = async (transferId: string) => (await db.query<{ external_id: string }>(`select external_id from ops.external_ref where entity_type = 'transfer' and provider = 'simulator' and entity_id = $1`, [transferId])).rows[0]?.external_id;
const balance = async () => (await app.services.accounts.institutionBalance(INST, 'ILS')).minor;

/** Signs a person up with OTP and a passkey; their token carries `roles`, and they hold a fresh step-up. */
async function person(phone: string, roles: string[]): Promise<{ partyId: string; access: string; stepUp: string }> {
  const s = app.services;
  const started = await s.otp.start({ phone, locale: 'he' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `web-${phone}`, deviceName: 'Console' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `web-${phone}`, deviceName: 'Console', response: await device.register(r1.options!) });
  const partyId = (await s.tokens.verifyAccess(r2.tokens!.accessToken)).partyId;
  await s.identity.setUserRoles(partyId, roles);
  const access = (await s.tokens.issue({ partyId, deviceId: `web-${phone}`, roles })).accessToken;
  const principal = await s.tokens.verifyAccess(access);
  devices.set(partyId, device);
  const su = await s.stepUp.start(principal);
  return { partyId, access, stepUp: (await s.stepUp.complete(principal, await device.authenticate(su.options))).stepUpToken };
}

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost(fixedClock(NOW.toISOString()) as AdvanceableClock);
  const keys = await generateKeyPair('ES256');
  const jwk = { ...(await exportJWK(keys.publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' };
  const base = { db, registry: host.registry, market: 'IL' as const, signingKey: await generateSigningKey(), issuer: ISSUER, clock: () => NOW, staffJwks: [jwk], oauth: { consentUrl: 'https://app.zuz.example/connect' }, cimd: {
    resolve: async () => ['93.184.216.34'],
    fetch: async (url: string) => ({ status: 200, headers: { get: () => null }, text: async () => JSON.stringify({ client_id: url, client_name: 'Trip Planner', redirect_uris: [REDIRECT] }) }),
  } };
  app = createApp({ ...base, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'payouts.nium': true, 'institutions.money': true, 'mcp.enabled': true }) });
  // The sessions are the first app's, so a bearer signed in there is good here too.
  appOff = createApp({ ...base, identity: app.services.identity, flags: new StaticFlags(undefined, { 'wallet.enabled': true }) });
  staffBearer = await (await staffFor(db, 'ada', ['admin'], { key: keys.privateKey, now: NOW })).token(NOW);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL'), ($2, 'Other', 'IL')`, [INST, OTHER]);
  for (const i of [INST, OTHER]) {
    await decideKyb(db, i);
    await verifiedPayoutAccount(db, i, IBAN, 'Yeshivat Example');
  }
  staff.one = await person('+972501240001', ['org_finance']);
  staff.two = await person('+972501240002', ['org_finance']);
  staff.other = await person('+972501240003', ['org_finance']);
  await db.query(`insert into org.staff (party_id, institution_id, role) values ($1, $4, 'finance'), ($2, $4, 'finance'), ($3, $5, 'finance')`, [staff.one.partyId, staff.two.partyId, staff.other.partyId, INST, OTHER]);
  // The yeshiva holds ₪20,000: a member's fee, posted the way collections posts it, into its own account.
  const member = await person('+972501240009', ['member']);
  memberAccess = member.access;
  await runLoad(app.services.loads, { payerPartyId: member.partyId, memberPartyId: member.partyId, method: 'card', amount: money(2_000_000n, 'ILS'), paymentMethodId: 'pm_ok' }, 'fund-member', NOW);
  const wallet = await app.services.accounts.memberAccount(member.partyId, 'wallet', 'ILS');
  const own = await app.services.accounts.institutionAccount(INST, 'ILS');
  await app.services.ledger.post({ idempotencyKey: 'fee:fund-inst', kind: 'fee', effectiveAt: NOW, postings: [{ accountId: wallet, currency: 'ILS', amountMinor: 2_000_000n }, { accountId: own, currency: 'ILS', amountMinor: -2_000_000n }], metadata: { institutionId: INST, memberPartyId: member.partyId, feeItemId: uuidv7(NOW) } });
}, 60_000);
afterAll(async () => db.close());

describe('institution payouts (T-0527)', () => {
  it('finance lists the payouts and what the account holds; another institution gets 404, a member 403', async () => {
    expect(await list(staff.one)).toEqual({ items: [], available: { minor: '2000000', currency: 'ILS' } });
    expect((await call(staff.other, 'GET', `/v1/institutions/${INST}/payouts`)).status).toBe(404);
    expect((await call({ access: memberAccess }, 'GET', `/v1/institutions/${INST}/payouts`)).status).toBe(403);
  });

  it('₪2,000 withdrawn to the institution\'s own account pays out at once, and the export reads it', async () => {
    const r = await pay(staff.one, '200000', 'inst-po-1');
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ state: 'processing', amount: { minor: '200000' }, payee: { name: 'Yeshivat Example', ibanLast4: '9999' }, reference: 'roof repair', requiredApprovals: 1, approvedBy: [{ displayName: 'Finance •••• 0001' }], requestedBy: { displayName: 'Finance •••• 0001' }, requestedByMe: true });
    expect(await balance()).toBe(1_800_000n);
    const po = (await vendorPayoutOf((r.body as Item).id))!;
    expect((await hook(sim().nextWebhook(po))).status).toBe(200);
    expect((await hook(sim().nextWebhook(po))).status).toBe(200);
    expect((await list(staff.two)).items[0]).toMatchObject({ state: 'settled', requestedByMe: false });
    const e = await monthlyExport(db, INST, '2026-11', 'ILS');
    expect(e.rows.find((x) => x.kind === 'payout')).toMatchObject({ amount: money(-200_000n, 'ILS'), description: 'Payout to Yeshivat Example •••• 9999: roof repair' });
    expect(e.totals.payoutsOut).toEqual(money(-200_000n, 'ILS'));
  });

  it('over ₪5,000 it waits; the requester cannot approve; a second finance member can and it submits; approving again is a no-op', async () => {
    const r = await pay(staff.one, '600000', 'inst-po-2');
    const id = (r.body as Item).id;
    expect(r.body).toMatchObject({ state: 'awaiting_second_approval', requiredApprovals: 2, approvedBy: [{ displayName: 'Finance •••• 0001' }] });
    // The ₪6,000 is set aside while it waits (T-0550): not available, still the institution's.
    expect(await balance()).toBe(1_200_000n);
    expect((await app.services.accounts.institutionReserved(INST, 'ILS')).minor).toBe(600_000n);
    const self = await call(staff.one, 'POST', `/v1/payouts/${id}/approve`, undefined, 'approve-self-1');
    expect([self.status, (self.body as { code: string }).code]).toEqual([409, 'IDEMPOTENCY_CONFLICT']);
    expect((await call({ access: staff.two.access, stepUp: '' }, 'POST', `/v1/payouts/${id}/approve`, undefined, 'approve-2-nostep')).body).toMatchObject({ code: 'STEP_UP_REQUIRED' });
    const approved = await call(staff.two, 'POST', `/v1/payouts/${id}/approve`, undefined, 'approve-2-1');
    expect(approved.body).toMatchObject({ state: 'processing', approvedBy: [{ displayName: 'Finance •••• 0001' }, { displayName: 'Finance •••• 0002' }], requestedByMe: false });
    expect(await balance()).toBe(1_200_000n);
    const again = await call(staff.two, 'POST', `/v1/payouts/${id}/approve`, undefined, 'approve-2-2');
    expect(again.body).toMatchObject({ state: 'processing' });
    expect(await balance()).toBe(1_200_000n);
    expect((await call(staff.other, 'POST', `/v1/payouts/${id}/approve`, undefined, 'approve-other')).status).toBe(404);
  });

  it('a rejected payout ends with no journal and needs a reason; nothing more can be decided on it', async () => {
    const r = await pay(staff.one, '700000', 'inst-po-3');
    const id = (r.body as Item).id;
    expect((await call(staff.two, 'POST', `/v1/payouts/${id}/reject`, { reason: ' ' }, 'reject-blank')).status).toBe(422);
    const rejected = await call(staff.two, 'POST', `/v1/payouts/${id}/reject`, { reason: 'Wrong supplier' }, 'reject-1');
    expect(rejected.body).toMatchObject({ state: 'rejected', failureCode: 'REJECTED' });
    expect((await db.query<{ n: number }>(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, [settleKey('inst-po-3')])).rows[0]!.n).toBe(0);
    expect(await balance()).toBe(1_200_000n);
    expect((await call(staff.two, 'POST', `/v1/payouts/${id}/reject`, { reason: 'Wrong supplier' }, 'reject-2')).body).toMatchObject({ state: 'rejected' });
    expect((await call(staff.two, 'POST', `/v1/payouts/${id}/approve`, undefined, 'approve-after-reject')).status).toBe(409);
  });

  it('never more than the account holds; another institution cannot pay out of this one', async () => {
    expect((await pay(staff.one, '1200001', 'inst-po-4')).body).toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
    expect((await pay(staff.other, '100000', 'inst-po-5')).status).toBe(404);
    expect(await balance()).toBe(1_200_000n);
  });

  it('pages with a cursor: the pages do not overlap and together hold every payout; a forged cursor is refused', async () => {
    // Every payout here was made at the same instant, so their order within it is the ids' tie; the pages still partition them.
    const all = (await list(staff.one)).items.map((i) => i.id);
    expect(all).toHaveLength(3);
    const first = await list(staff.one, '?limit=2');
    const second = await list(staff.one, `?limit=2&cursor=${first.nextCursor}`);
    expect(first.items).toHaveLength(2);
    expect(second.nextCursor).toBeUndefined();
    expect([...first.items, ...second.items].map((i) => i.id).sort()).toEqual([...all].sort());
    expect((await call(staff.one, 'GET', `/v1/institutions/${INST}/payouts?cursor=nope`)).status).toBe(422);
  });

  it('a withdrawal goes to the own verified account (T-0625): a body naming a payee is refused; the account reads masked; with no verified account, nothing goes', async () => {
    const named = await call(staff.one, 'POST', `/v1/institutions/${INST}/payouts`, { payee: { iban: 'IL070108000000012345678', name: 'Building Supplies Ltd' }, amount: { minor: '1000', currency: 'ILS' }, reference: 'supplier' }, 'po-named');
    expect(named).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED', reason: 'payee_not_accepted' } });
    const mine = await call(staff.one, 'GET', `/v1/institutions/${INST}/payout-account`);
    expect(mine.body).toEqual({ account: { ibanMasked: expect.stringMatching(/9999$/), holderName: 'Yeshivat Example' }, changePending: false });
    expect(JSON.stringify(mine.body)).not.toContain(IBAN);
    const none = uuidv7();
    await db.query(`insert into org.institution (id, name, market) values ($1, 'No Account Yet', 'IL')`, [none]);
    await decideKyb(db, none);
    await db.query('update org.staff set institution_id = $1 where party_id = $2', [none, staff.other.partyId]);
    expect((await call(staff.other, 'GET', `/v1/institutions/${none}/payout-account`)).body).toEqual({ changePending: false });
    expect((await pay(staff.other, '1000', 'po-none-1', none)).body).toMatchObject({ code: 'VALIDATION_FAILED', reason: 'no_verified_account' });
  });

  it('the money leaving between the request and the journal: 201 with the payout failed for INSUFFICIENT_FUNDS, nothing posted or asked of the rail, and the key answers the same again (T-2000)', async () => {
    const { accounts, ledger, payouts } = app.services;
    const [own, partner] = [await accounts.institutionAccount(INST, 'ILS'), await accounts.systemAccount('partner_settlement', 'ILS')];
    const held = await balance();
    const move = (key: string, minor: bigint) => ledger.post({ idempotencyKey: key, kind: 'adjustment', effectiveAt: NOW, postings: [{ accountId: own, currency: 'ILS', amountMinor: minor }, { accountId: partner, currency: 'ILS', amountMinor: -minor }] });
    const approved = payouts.approved.bind(payouts);
    const spy = vi.spyOn(payouts, 'approved').mockImplementationOnce(async (...a) => {
      const yes = await approved(...a);
      await move('inst-gone-spend', held - 99_999n);
      return yes;
    });
    const asked = vi.spyOn(sim(), 'createPayout');
    try {
      const r = await pay(staff.one, '100000', 'inst-po-gone');
      expect(r.status).toBe(201);
      expect(r.body).toMatchObject({ state: 'failed', amount: { minor: '100000' }, reference: 'roof repair' });
      expect(await balance()).toBe(99_999n);
      expect(await app.services.transfers.byKey('inst-po-gone')).toMatchObject({ state: 'failed', failureCode: 'INSUFFICIENT_FUNDS' });
      await move('inst-gone-back', 99_999n - held);
      expect((await pay(staff.one, '100000', 'inst-po-gone')).body).toEqual(r.body);
      expect(asked).not.toHaveBeenCalled();
      expect((await db.query(`select 1 from ledger.journal where idempotency_key like 'inst-po-gone%'`)).rows).toEqual([]);
      expect(await balance()).toBe(held);
      expect((await list(staff.two)).items.find((x) => x.id === (r.body as Item).id)).toMatchObject({ state: 'failed' });
    } finally {
      spy.mockRestore();
      asked.mockRestore();
    }
  });
});

describe('a cooled-off institution payout keeps its requester (T-0628)', () => {
  // Found recording REC-13 (T-0927): the approval was asked for only after the cool-off, by the worker's sweep,
  // which rebuilt the requester from an approval that did not exist yet and named the institution instead. The
  // person who asked could then approve their own withdrawal.
  it('the requester is recorded at the request: after the 24 hours they still cannot approve, and a second finance member can', async () => {
    const third = uuidv7(NOW);
    await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Third', 'IL')`, [third]);
    await decideKyb(db, third);
    await verifiedPayoutAccount(db, third, IBAN, 'Yeshivat Third');
    const [a, b] = [await person('+972501240011', ['org_finance']), await person('+972501240012', ['org_finance'])];
    await db.query(`insert into org.staff (party_id, institution_id, role) values ($1, $3, 'finance'), ($2, $3, 'finance')`, [a.partyId, b.partyId, third]);
    const own = await app.services.accounts.institutionAccount(third, 'ILS');
    const income = await app.services.accounts.systemAccount('partner_settlement', 'ILS');
    await app.services.ledger.post({ idempotencyKey: 'deposit:third:settle', kind: 'deposit', effectiveAt: NOW, postings: [{ accountId: income, currency: 'ILS', amountMinor: 2_000_000n }, { accountId: own, currency: 'ILS', amountMinor: -2_000_000n }], metadata: { institutionId: third } });

    const r = await pay(a, '600000', 'cool-po-1', third);
    const id = (r.body as Item).id;
    // A new account and over ₪2,000: it cools off, and already says who asked.
    expect(r.body).toMatchObject({ state: 'cooling_off', requestedBy: { displayName: 'Finance •••• 0011' }, requestedByMe: true });
    // Nobody decides while it cools off, the second member included.
    const early = await call(b, 'POST', `/v1/payouts/${id}/approve`, undefined, 'cool-approve-early');
    expect([early.status, (early.body as { detail: string }).detail]).toEqual([409, 'This payout is still cooling off']);

    const later = new Date(NOW.getTime() + 24 * 3_600_000 + 60_000);
    const t = (await app.services.transfers.get(id))!;
    const resumed = await runPayout(app.services.payouts, await app.services.payouts.inputFor(t), t.idempotencyKey, later);
    expect(resumed.waiting).toBe('approval');
    const one = ((await call(a, 'GET', `/v1/institutions/${third}/payouts`)).body as { items: Item[] }).items.find((x) => x.id === id);
    expect(one).toMatchObject({ state: 'awaiting_second_approval', requiredApprovals: 2, requestedBy: { displayName: 'Finance •••• 0011' }, approvedBy: [{ displayName: 'Finance •••• 0011' }], requestedByMe: true });
    const self = await call(a, 'POST', `/v1/payouts/${id}/approve`, undefined, 'cool-approve-self');
    expect([self.status, (self.body as { code: string }).code]).toEqual([409, 'IDEMPOTENCY_CONFLICT']);
    const approved = await call(b, 'POST', `/v1/payouts/${id}/approve`, undefined, 'cool-approve-b');
    expect(approved.body).toMatchObject({ state: 'processing', approvedBy: [{ displayName: 'Finance •••• 0011' }, { displayName: 'Finance •••• 0012' }] });
    expect((await app.services.accounts.institutionBalance(third, 'ILS')).minor).toBe(1_400_000n);
  });
});


describe('T-0556: an institution payout is not a member\'s to cancel', () => {
  it('a member token, or the institution\'s own finance staff, naming an institution payout id gets 404 and the payout is untouched; reject stays the institution\'s route', async () => {
    const item = (await list(staff.one)).items[0]!;
    const before = (await app.services.transfers.get(item.id))!.state;
    const asMember = await call({ access: memberAccess }, 'POST', `/v1/payouts/${item.id}/cancel`, undefined, 'inst-cancel-1');
    expect(asMember.status).toBe(404);
    const asStaff = await call(staff.one, 'POST', `/v1/payouts/${item.id}/cancel`, undefined, 'inst-cancel-2');
    expect(asStaff.status).toBe(404);
    expect((await app.services.transfers.get(item.id))!.state).toBe(before);
  });
});

describe('TST-PO-001: member payout reads (T-1774)', () => {
  const MEMBER_IBAN = 'IL070108000000012345678';
  type Mine = { id: string; state: string; amount: { minor: string; currency: string }; payee: { name: string; ibanLast4: string }; reference: string; createdAt: string; scheduledFor?: string; failureCode?: string; cancellable?: boolean };
  type Page = { items: Mine[]; nextCursor?: string };
  let seq = 0;
  let phone = 0;

  async function newMember() {
    const m = await person(`+9725012417${String(phone++).padStart(2, '0')}`, ['member']);
    await runLoad(app.services.loads, { payerPartyId: m.partyId, memberPartyId: m.partyId, method: 'card', amount: money(1_000_000n, 'ILS'), paymentMethodId: 'pm_ok' }, `fund-mine-${m.partyId}`, NOW);
    return m;
  }
  const ask = (party: string, minor: bigint, at = NOW) =>
    app.services.payouts.request(party, { payee: { iban: MEMBER_IBAN, name: 'Noa Example' }, amount: { minor: minor.toString(), currency: 'ILS' }, reference: 'rent' }, `mine-po-${++seq}-${party}`, at);
  /** The assistant's request, the member's approval and the code trade, through the API. */
  async function assistantToken(m: { access: string; stepUp: string }): Promise<string> {
    const verifier = randomBytes(32).toString('base64url');
    const scopes = ['balances:read', 'transactions:read'];
    const q = new URLSearchParams({ response_type: 'code', client_id: CLIENT, redirect_uri: REDIRECT, state: 's', scope: scopes.join(' '), code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', resource: `${ISSUER}/mcp` });
    const asked = await dispatch(app, { method: 'GET', url: `/oauth/authorize?${q}`, headers: {}, rawBody: '', now: NOW });
    const request = new URL(asked.headers!['location']!).pathname.split('/').pop()!;
    const approved = await call(m, 'POST', `/oauth/requests/${request}/approve`, { scopes });
    const code = new URL((approved.body as { redirect: string }).redirect).searchParams.get('code')!;
    const trade = new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: CLIENT, redirect_uri: REDIRECT });
    const r = await dispatch(app, { method: 'POST', url: '/oauth/token', headers: { 'content-type': 'application/x-www-form-urlencoded' }, rawBody: trade.toString(), now: NOW });
    return (r.body as { access_token: string }).access_token;
  }
  const get = (who: { access: string }, path = '') => call(who, 'GET', `/v1/payouts${path}`);
  const page = async (who: { access: string }, query = '') => (await get(who, query)).body as Page;
  const one = async (who: { access: string }, id: string) => (await get(who, `/${id}`)).body as Mine;
  const cancel = (who: { access: string }, id: string) => call(who, 'POST', `/v1/payouts/${id}/cancel`, undefined, `mine-cancel-${++seq}`);

  it('lists newest first, two to a page by the cursor, and ends; each answers alone; only the last four digits of the IBAN appear', async () => {
    const m = await newMember();
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push((await ask(m.partyId, 1_000n, new Date(NOW.getTime() + i * 1000))).id);
    const first = await page(m, '?limit=2');
    expect(first.items.map((x) => x.id)).toEqual([ids[2], ids[1]]);
    const second = await page(m, `?limit=2&cursor=${first.nextCursor}`);
    expect(second.items.map((x) => x.id)).toEqual([ids[0]]);
    expect(second.nextCursor).toBeUndefined();
    expect(await one(m, ids[0]!)).toEqual({ id: ids[0], state: 'processing', amount: { minor: '1000', currency: 'ILS' }, payee: { name: 'Noa Example', ibanLast4: '5678' }, reference: 'rent', createdAt: NOW.toISOString() });
    for (const r of [await get(m), await get(m, `/${ids[0]}`)]) {
      const text = JSON.stringify(r.body);
      expect(text).toContain('"ibanLast4":"5678"');
      expect(text).not.toContain(MEMBER_IBAN);
    }
  });

  it('payouts of the same millisecond page with none lost or repeated', async () => {
    const m = await newMember();
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push((await ask(m.partyId, 1_000n)).id);
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const p: Page = await page(m, `?limit=1${cursor ? `&cursor=${cursor}` : ''}`);
      seen.push(...p.items.map((x) => x.id));
      cursor = p.nextCursor;
    } while (cursor && seen.length < 10);
    expect([...seen].sort()).toEqual([...ids].sort());
  });

  it('a page holds 20 by default and 50 at most', async () => {
    const m = await newMember();
    for (let i = 0; i < 51; i++) await ask(m.partyId, 100n);
    expect((await page(m)).items).toHaveLength(20);
    expect((await page(m, '?limit=500')).items).toHaveLength(50);
    expect((await page(m, '?limit=2.5')).items).toHaveLength(2);
  }, 60_000);

  it('a cursor this API did not give is a 422', async () => {
    const m = await newMember();
    const forged = (c: unknown) => Buffer.from(JSON.stringify(c)).toString('base64url');
    const id = uuidv7(NOW);
    const bad = ['nope', forged({ at: NOW.toISOString(), id: '-'.repeat(36) }), ...['1', '0000-01-01T00:00:00.000Z', '0999-12-31T23:59:59.999Z', '+010000-01-01T00:00:00.000Z', '-000001-01-01T00:00:00.000Z'].map((at) => forged({ at, id }))];
    for (const c of bad) {
      for (const r of [await get(m, `?cursor=${c}`), await call(staff.one, 'GET', `/v1/institutions/${INST}/payouts?cursor=${c}`)]) {
        expect([r.status, (r.body as { code: string }).code]).toEqual([422, 'VALIDATION_FAILED']);
      }
    }
  });

  it('another member\'s payout, an institution\'s, an unknown and a badly formed id are the same 404; the list holds only the caller\'s', async () => {
    const [m, other] = [await newMember(), await newMember()];
    const theirs = (await ask(other.partyId, 1_000n)).id;
    const institutions = (await list(staff.one)).items[0]!.id;
    const answers = [];
    for (const id of [theirs, institutions, uuidv7(NOW), 'not-an-id', '-'.repeat(36)]) {
      const r = await get(m, `/${id}`);
      const { traceId, ...problem } = r.body as Record<string, unknown>;
      expect(traceId).toBeDefined();
      answers.push({ status: r.status, problem });
    }
    expect(answers[0]).toMatchObject({ status: 404, problem: { code: 'NOT_FOUND' } });
    for (const a of answers) expect(a).toEqual(answers[0]);
    expect((await page(m)).items).toEqual([]);
    expect((await page(staff.one)).items).toEqual([]);
  });

  it('with payouts.nium off both are FEATURE_OFF, a known and an unknown id alike; no bearer is 401; a staff bearer is refused', async () => {
    const m = await newMember();
    const id = (await ask(m.partyId, 1_000n)).id;
    const send = (target: App, url: string, headers: Record<string, string>) => dispatch(target, { method: 'GET', url, headers, rawBody: '', now: NOW });
    for (const url of ['/v1/payouts', '/v1/payouts?cursor=nope', `/v1/payouts/${id}`, `/v1/payouts/${uuidv7(NOW)}`]) {
      const off = await send(appOff, url, { authorization: `Bearer ${m.access}` });
      expect([off.status, (off.body as { code: string }).code]).toEqual([404, 'FEATURE_OFF']);
      expect((await send(app, url, {})).status).toBe(401);
      const asStaff = await send(app, url, { authorization: `Bearer ${staffBearer}` });
      expect([asStaff.status, (asStaff.body as { code: string }).code]).toEqual([403, 'FORBIDDEN']);
    }
  });

  it('an assistant token, good on /mcp, is refused on both reads', async () => {
    const m = await newMember();
    const id = (await ask(m.partyId, 1_000n)).id;
    const assistant = await assistantToken(m);
    expect(await new McpTokenValidator(db, { jwks: (await app.services.tokens.jwks()) as never, issuer: ISSUER }, `${ISSUER}/mcp`).validate(`Bearer ${assistant}`, NOW)).toMatchObject({ ok: true, principal: { partyId: m.partyId } });
    for (const path of ['', `/${id}`]) expect((await get({ access: assistant }, path)).status).toBe(401);
  });

  it('TST-PO-002: a cooling-off payout shows when it is due and can be cancelled; a submitted one cannot; cancelPayout agrees', async () => {
    const m = await newMember();
    const cooling = (await ask(m.partyId, 300_000n)).id;
    expect(await one(m, cooling)).toMatchObject({ state: 'cooling_off', scheduledFor: new Date(NOW.getTime() + 24 * 3_600_000).toISOString(), cancellable: true });
    expect((await cancel(m, cooling)).status).toBe(200);
    const after = await one(m, cooling);
    expect(after.state).toBe('cancelled');
    expect(after).not.toHaveProperty('cancellable');
    expect(after).not.toHaveProperty('scheduledFor');

    const sent = (await ask(m.partyId, 1_000n)).id;
    const view = await one(m, sent);
    expect(view.state).toBe('processing');
    expect(view).not.toHaveProperty('cancellable');
    expect((await cancel(m, sent)).status).toBe(409);
  });

  it('TST-PO-002: a failed payout shows failed with its code, and a reversed one keeps it', async () => {
    const m = await newMember();
    for (const [minor, state] of [[300_000n, 'failed'], [1_000n, 'reversed']] as const) {
      const id = (await ask(m.partyId, minor)).id;
      await app.services.payouts.fail((await app.services.transfers.get(id))!, 'PAYOUT_FAILED', NOW);
      const view = await one(m, id);
      expect(view).toMatchObject({ state, failureCode: 'PAYOUT_FAILED' });
      expect(view).not.toHaveProperty('cancellable');
    }
  });
});

describe('TST-AUTH-003: the 24-hour recovery hold covers approving an institution payout (T-1883)', () => {
  // The last minute of a hold: it started RECOVERY_HOLD_MS before `until`.
  const started = NOW.getTime() + 60_000 - RECOVERY_HOLD_MS;
  const until = new Date(started + RECOVERY_HOLD_MS);
  const before = new Date(until.getTime() - 1);
  const refusal = { status: 403, body: { code: 'RECOVERY_HOLD', restrictedUntil: until.toISOString() } };
  let held: { access: string; stepUp: string };
  beforeAll(async () => {
    const s = app.services;
    const who = await person('+972501240021', ['org_finance']);
    await db.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'finance')`, [who.partyId, INST]);
    await s.identity.setRestriction(who.partyId, until.toISOString(), 'otp_recovery');
    const access = (await s.tokens.issue({ partyId: who.partyId, deviceId: 'web-+972501240021', roles: ['org_finance'] })).accessToken;
    const principal = await s.tokens.verifyAccess(access);
    const su = await s.stepUp.start(principal);
    held = { access, stepUp: (await s.stepUp.complete(principal, await devices.get(who.partyId)!.authenticate(su.options))).stepUpToken };
  });
  const decide = (id: string, verb: 'approve' | 'reject', key: string, now: Date, body?: unknown) =>
    dispatch(app, { method: 'POST', url: `/v1/payouts/${id}/${verb}`, headers: { authorization: `Bearer ${held.access}`, 'x-step-up': held.stepUp, 'idempotency-key': key }, rawBody: body === undefined ? '' : JSON.stringify(body), now });
  const written = async () => ({
    transfers: (await db.query('select * from ops.transfer order by id')).rows,
    events: (await db.query('select * from ops.transfer_event order by id')).rows,
    requests: (await db.query('select * from ops.approval_request order by id')).rows,
    decisions: (await db.query('select count(*)::int as n from ops.approval_decision')).rows[0],
    journals: (await db.query('select count(*)::int as n from ledger.journal')).rows[0],
    audit: (await db.query('select count(*)::int as n from audit.entry')).rows[0],
  });
  const waiting = async (key: string) => ((await pay(staff.one, '550000', key)).body as Item).id;

  it('approve is refused to the last millisecond, writes nothing and calls no provider, works when the hold ends, and its replay is refused', async () => {
    const id = await waiting('held-po-1');
    const provider = vi.spyOn(sim(), 'createPayout');
    const untouched = await written();
    for (const now of [NOW, before]) expect(await decide(id, 'approve', 'held-approve-1', now)).toMatchObject(refusal);
    expect(provider).not.toHaveBeenCalled();
    expect(await written()).toEqual(untouched);
    expect(await decide(id, 'approve', 'held-approve-1', until)).toMatchObject({ status: 200, body: { state: 'processing' } });
    expect(provider).toHaveBeenCalledTimes(1);
    expect(await decide(id, 'approve', 'held-approve-1', before)).toMatchObject(refusal);
    provider.mockRestore();
  });

  it('rejecting stays open in the hold', async () => {
    const id = await waiting('held-po-2');
    expect(await decide(id, 'reject', 'held-reject-1', NOW, { reason: 'Wrong supplier' })).toMatchObject({ status: 200, body: { state: 'rejected' } });
  });
});
