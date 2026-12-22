// T-0527 institution payouts over HTTP (TST-PO-001, TST-PO-002, TST-INS-004): the yeshiva's finance staff
// pay out of its own account (T-0613) and list its payouts; over ₪5,000 a second finance member approves,
// never the requester; a rejected payout ends with no journal; replaying an approve is a no-op; another
// institution's staff get 404; the account never goes below zero; the export reads the payout.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { fixedClock, SIM_OTP_CODE, SimPasskeyDevice, type AdvanceableClock, type PayoutSimulator } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { RECOVERY_HOLD_MS } from '../auth/recovery.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import { monthlyExport } from '../institutions/export.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { decideKyb, verifiedPayoutAccount } from '../test-institution.ts';
import { runLoad } from '../wallet/loads.ts';
import { runPayout, settleKey } from './service.ts';

let db: TestDatabase;
let app: App;
let host: SimulatorHost;
const NOW = new Date('2026-11-10T09:00:00Z');
const INST = uuidv7(NOW);
const OTHER = uuidv7(NOW);
const IBAN = 'IL620108000000099999999';
const devices = new Map<string, SimPasskeyDevice>();
const staff: Record<'one' | 'two' | 'other', { partyId: string; access: string; stepUp: string }> = { one: { partyId: '', access: '', stepUp: '' }, two: { partyId: '', access: '', stepUp: '' }, other: { partyId: '', access: '', stepUp: '' } };
let memberAccess = '';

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
  const access = (await s.tokens.issue({ partyId, deviceId: `web-${phone}`, roles })).accessToken;
  const principal = await s.tokens.verifyAccess(access);
  devices.set(partyId, device);
  const su = await s.stepUp.start(principal);
  return { partyId, access, stepUp: (await s.stepUp.complete(principal, await device.authenticate(su.options))).stepUpToken };
}

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost(fixedClock(NOW.toISOString()) as AdvanceableClock);
  app = createApp({ db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'payouts.nium': true, 'institutions.money': true }) });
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
