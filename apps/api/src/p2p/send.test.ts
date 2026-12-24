// P2P send (T-0505) end to end over PGlite and the simulators with real passkeys and step-up.
// TST-PAY-001: A sends ₪50 to verified B, both wallet postings land in one journal and B's notification
// is queued within 5 s. TST-PAY-002: ₪1,200 against ₪1,000 remaining → LIMIT_EXCEEDED with the remaining
// amount. TST-PAY-005: two POSTs with one key → one transfer, one journal, one notification. TST-PAY-003: a
// first ₪600 to a new counterparty holds two hours with cancel (T-0506). TST-PAY-006: a send to a member who
// receives in the other currency converts at the club rate with their plan markup, once, at the start (T-0515).
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { DomainError, money, uuidv7, type Money } from '@zuz/domain';
import { SIM_OTP_CODE, SimPasskeyDevice, type NotifySimulator } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import { PostgresPreferenceStore } from '../notify/preferences.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import type { Transfer } from '../transfers/service.ts';
import { runLoad } from '../wallet/loads.ts';
import { HOLD_MS, holdKey, releaseKey } from './holds.ts';
import { claimRequest, payKey, REQUEST_TTL_MS } from './requests.ts';
import { RECEIVED_TEMPLATE, runSend, settleKey, usageKey, type P2pSendService, type SendActivities, type SendRun } from './send.ts';

let db: TestDatabase;
let app: App;
let host: SimulatorHost;
const NOW = new Date('2026-11-10T09:00:00Z');

interface Member {
  partyId: string;
  phone: string;
  access: string;
  stepUp: string;
}

async function register(phone: string, kyc = true): Promise<Member> {
  const s = app.services;
  const started = await s.otp.start({ phone, locale: 'he' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Noa' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Noa', response: await device.register(r1.options!) });
  const access = r2.tokens!.accessToken;
  const principal = await s.tokens.verifyAccess(access);
  const su = await s.stepUp.start(principal);
  const stepUp = (await s.stepUp.complete(principal, await device.authenticate(su.options))).stepUpToken;
  if (kyc) {
    const session = await s.kyc.start(principal.partyId, 'T1', `kyc-${principal.partyId}`, NOW);
    await dispatch(app, { method: 'POST', url: '/v1/hooks/kyc', headers: { 'x-sim-signature': 'sim' }, rawBody: JSON.stringify({ eventId: `evt-kyc-${principal.partyId}`, sessionId: session.sessionId, status: 'approved' }), now: NOW });
  }
  return { partyId: principal.partyId, phone, access, stepUp };
}

const send = (from: Member, body: Record<string, unknown>, key: string, h: Record<string, string> = {}) => dispatch(app, { method: 'POST', url: '/v1/transfers', headers: { authorization: `Bearer ${from.access}`, 'idempotency-key': key, 'x-step-up': from.stepUp, ...h }, rawBody: JSON.stringify(body), now: NOW });
const ils = (minor: string) => ({ minor, currency: 'ILS' });
const usd = (minor: string) => ({ minor, currency: 'USD' });
const fund = (m: Member, minor: bigint, currency: 'ILS' | 'USD' = 'ILS') => runLoad(app.services.loads, { payerPartyId: m.partyId, memberPartyId: m.partyId, method: 'card', amount: money(minor, currency), paymentMethodId: 'pm_ok' }, `fund-${m.partyId}-${currency}-${minor}`, NOW);
const available = async (partyId: string, currency: 'ILS' | 'USD' = 'ILS') => (await app.services.accounts.purses(partyId)).find((p) => p.currency === currency)!.available.minor;
/** Every posting of the journal under the key: who (a member, or the system account's type), the currency, the amount. */
const postingsOf = async (key: string) =>
  (
    await db.query<{ owner: string; currency: string; amount_minor: string }>(
      `select case when a.type in ('wallet', 'pending') then a.owner_party_id::text else a.type::text end as owner, p.currency::text, p.amount_minor::text from ledger.posting p join ledger.account a on a.id = p.account_id join ledger.journal j on j.id = p.journal_id where j.idempotency_key = $1 order by p.amount_minor desc`,
      [key],
    )
  ).rows;
const metadataOf = async (key: string) => (await db.query<{ metadata: Record<string, unknown> }>(`select metadata from ledger.journal where idempotency_key = $1`, [key])).rows[0]!.metadata;
const notifySim = () => host.simulators.notify as NotifySimulator;

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost();
  app = createApp({ db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'p2p.enabled': true }) });
}, 60_000);
afterAll(async () => db.close());

describe('POST /transfers', () => {
  it('TST-PAY-001: A sends ₪50 to verified B; both wallets move in one journal and B is told within 5 s', async () => {
    const a = await register('+972501000001');
    const b = await register('+972501000002');
    await fund(a, 20_000n);
    const before = notifySim().sent.length;
    const started = Date.now();
    const r = await send(a, { toPartyId: b.partyId, amount: ils('5000'), note: 'קפה ☕' }, 'send-a-b-1');
    const elapsed = Date.now() - started;
    expect(r.status).toBe(201);
    expect(r.body).toEqual({ id: expect.any(String), state: 'settled', amount: ils('5000') });
    expect(await available(a.partyId)).toBe(15_000n);
    expect(await available(b.partyId)).toBe(5_000n);

    const t = (await app.services.transfers.byKey('send-a-b-1'))!;
    expect(t).toMatchObject({ kind: 'p2p', state: 'settled', fromPartyId: a.partyId, toPartyId: b.partyId, note: 'קפה ☕' });
    expect((await app.services.transfers.history(t.id)).map((e) => e.to)).toEqual(['created', 'submitted', 'settled']);
    const postings = (await db.query<{ owner: string; amount_minor: string }>(`select a.owner_party_id as owner, p.amount_minor::text from ledger.posting p join ledger.account a on a.id = p.account_id join ledger.journal j on j.id = p.journal_id where j.idempotency_key = $1 and j.kind = 'p2p' order by p.amount_minor desc`, [settleKey('send-a-b-1')])).rows;
    expect(postings).toEqual([
      { owner: a.partyId, amount_minor: '5000' },
      { owner: b.partyId, amount_minor: '-5000' },
    ]);
    expect(t.journalId).toBe((await db.query<{ id: string }>(`select id from ledger.journal where idempotency_key = $1`, [settleKey('send-a-b-1')])).rows[0]!.id);

    const sent = notifySim().sent.slice(before);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ channel: 'sms', to: b.phone, template: RECEIVED_TEMPLATE, category: 'money', data: { amount: '₪50.00', transferId: t.id } });
    expect(JSON.stringify(sent[0])).not.toContain('קפה');
    expect(elapsed).toBeLessThan(5_000);
  });

  it('TST-PAY-005: two POSTs with one key are one transfer, one journal, one notification; the key of another operation is refused', async () => {
    const a = await register('+972501000003');
    const b = await register('+972501000004');
    await fund(a, 10_000n);
    const before = notifySim().sent.length;
    const [r1, r2] = await Promise.all([send(a, { toPartyId: b.partyId, amount: ils('1000') }, 'send-twice-1'), send(a, { toPartyId: b.partyId, amount: ils('1000') }, 'send-twice-1')]);
    expect(r1.status).toBe(201);
    expect(r2.status).toBe(201);
    expect((r1.body as { id: string }).id).toBe((r2.body as { id: string }).id);
    const r3 = await send(a, { toPartyId: b.partyId, amount: ils('1000') }, 'send-twice-1');
    expect(r3.body).toEqual(r1.body);
    expect(await available(a.partyId)).toBe(9_000n);
    expect(await available(b.partyId)).toBe(1_000n);
    expect((await db.query<{ n: number }>(`select count(*)::int as n from ops.transfer where idempotency_key = 'send-twice-1'`)).rows[0]).toEqual({ n: 1 });
    expect((await db.query<{ n: number }>(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, [settleKey('send-twice-1')])).rows[0]).toEqual({ n: 1 });
    expect(notifySim().sent.length - before).toBe(1);

    // Another member replaying A's key, or A reusing a load's key, is a conflict, not a second transfer.
    expect((await send(b, { toPartyId: a.partyId, amount: ils('1000') }, 'send-twice-1')).body).toMatchObject({ status: 409, code: 'IDEMPOTENCY_CONFLICT' });
    expect((await send(a, { toPartyId: b.partyId, amount: ils('100') }, `fund-${a.partyId}-ILS-10000`)).body).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });

  it('TST-PAY-002: ₪1,200 against ₪1,000 remaining is refused with the remaining amount; the lower cap binds', async () => {
    const a = await register('+972501000005');
    const b = await register('+972501000006');
    await fund(a, 500_000n);
    const r = await send(a, { toPartyId: b.partyId, amount: ils('120000') }, 'send-over-1');
    expect(r.body).toMatchObject({ status: 422, code: 'LIMIT_EXCEEDED', remaining: '100000', currency: 'ILS', limitedBy: 'risk' });
    expect(await app.services.transfers.byKey('send-over-1')).toBeUndefined();
    expect((await send(a, { toPartyId: b.partyId, amount: ils('60000') }, 'send-under-1')).status).toBe(201);
    expect((await send(a, { toPartyId: b.partyId, amount: ils('40001') }, 'send-over-2')).body).toMatchObject({ code: 'LIMIT_EXCEEDED', remaining: '40000' });
    // A trusted member with a plan: the plan's cap binds.
    await app.services.p2pLimits.setTier(a.partyId, 'trusted', 'staff:ops-1', 'test', NOW);
    await app.services.plans.ensurePlan('club', 'Zuz');
    await app.services.plans.createVersion({ planCode: 'club', price: money(4_900n, 'USD'), termMonths: 10, entitlements: { 'p2p.monthlySendMinor': { limit: '100000', unit: 'minor', period: 'month' } }, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
    const m = await app.services.memberships.create({ idempotencyKey: `m-${a.partyId}`, memberPartyId: a.partyId, funderPartyId: a.partyId, funderEmail: 'a@example.com', planCode: 'club' }, NOW);
    await app.services.memberships.setStatus(m.id, 'active', NOW);
    expect((await send(a, { toPartyId: b.partyId, amount: ils('120000') }, 'send-over-3')).body).toMatchObject({ code: 'LIMIT_EXCEEDED', remaining: '100000', limitedBy: 'entitlement' });
    expect((await send(a, { toPartyId: b.partyId, amount: ils('30000') }, 'send-plan-1')).status).toBe(201);
    expect((await send(a, { toPartyId: b.partyId, amount: ils('70001') }, 'send-over-4')).body).toMatchObject({ code: 'LIMIT_EXCEEDED', remaining: '70000', limitedBy: 'entitlement' });
  });

  it('TST-PAY-003: a first ₪600 to a new counterparty waits two hours with cancel; the next send to that pair does not', async () => {
    const a = await register('+972501000010');
    const b = await register('+972501000011');
    await fund(a, 100_000n);
    const before = notifySim().sent.length;
    const r = await send(a, { toPartyId: b.partyId, amount: ils('60000') }, 'hold-http-1');
    expect(r.status).toBe(201);
    expect(r.body).toEqual({ id: expect.any(String), state: 'pending_hold', amount: ils('60000'), holdReleasesAt: new Date(NOW.getTime() + 2 * 60 * 60_000).toISOString() });
    const id = (r.body as { id: string }).id;
    const purse = (await app.services.accounts.purses(a.partyId)).find((p) => p.currency === 'ILS')!;
    expect(purse.available.minor).toBe(40_000n);
    expect(purse.holds.minor).toBe(60_000n);
    expect(await available(b.partyId)).toBe(0n);
    expect(notifySim().sent.length).toBe(before);
    // Replay: the same held transfer.
    expect((await send(a, { toPartyId: b.partyId, amount: ils('60000') }, 'hold-http-1')).body).toEqual(r.body);

    // B cannot cancel A's send; A can, once, and the money is back.
    const cancel = (m: Member, key: string) => dispatch(app, { method: 'POST', url: `/v1/transfers/${id}/cancel`, headers: { authorization: `Bearer ${m.access}`, 'idempotency-key': key }, rawBody: '', now: NOW });
    expect((await cancel(b, 'cancel-b-1')).status).toBe(404);
    expect((await cancel(a, 'cancel-a-1')).body).toEqual({ id, state: 'cancelled', amount: ils('60000') });
    expect((await cancel(a, 'cancel-a-1')).body).toMatchObject({ state: 'cancelled' });
    expect(await available(a.partyId)).toBe(100_000n);
    expect((await db.query<{ n: number }>(`select count(*)::int as n from ledger.journal where idempotency_key = 'hold-http-1:hold:reversal'`)).rows[0]).toEqual({ n: 1 });

    // Under the threshold: straight through, and the pair is known from then on.
    expect((await send(a, { toPartyId: b.partyId, amount: ils('50000') }, 'hold-http-2')).body).toMatchObject({ state: 'settled' });
    expect((await send(a, { toPartyId: b.partyId, amount: ils('45000') }, 'hold-http-3')).body).toMatchObject({ state: 'settled' });
    expect(await available(b.partyId)).toBe(95_000n);
    // A settled send cannot be cancelled.
    const settledId = ((await send(a, { toPartyId: b.partyId, amount: ils('1000') }, 'hold-http-4')).body as { id: string }).id;
    expect((await dispatch(app, { method: 'POST', url: `/v1/transfers/${settledId}/cancel`, headers: { authorization: `Bearer ${a.access}`, 'idempotency-key': 'cancel-settled' }, rawBody: '', now: NOW })).body).toMatchObject({ status: 409, code: 'IDEMPOTENCY_CONFLICT' });
  });

  it('the gate and the eligibility: step-up, flag, key, verified members on both sides, the balance, the body', async () => {
    const a = await register('+972501000007');
    const b = await register('+972501000008');
    const stranger = await register('+972501000009', false);
    await fund(a, 1_000n);
    expect((await send(a, { toPartyId: b.partyId, amount: ils('100') }, 'gate-1', { 'x-step-up': '' })).body).toMatchObject({ code: 'STEP_UP_REQUIRED' });
    expect((await send(a, { toPartyId: b.partyId, amount: ils('100') }, 'short')).status).toBe(422);
    const off = createApp({ db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, identity: app.services.identity, flags: new StaticFlags(undefined, { 'wallet.enabled': true }) });
    const su = await off.services.stepUp.start(await off.services.tokens.verifyAccess(a.access).catch(() => ({ partyId: a.partyId, roles: ['member'], sessionId: 's', deviceId: 'd' })));
    expect(su).toBeTruthy();
    await expect(off.services.p2p.send(a.partyId, { toPartyId: b.partyId, amount: ils('100') }, 'gate-flag', NOW)).resolves.toMatchObject({ state: 'settled' }); // the service itself has no flag: the handler gates
    expect((await dispatch(off, { method: 'POST', url: '/v1/transfers', headers: { authorization: `Bearer ${a.access}`, 'idempotency-key': 'gate-flag-2', 'x-step-up': a.stepUp }, rawBody: JSON.stringify({ toPartyId: b.partyId, amount: ils('100') }), now: NOW })).body).toMatchObject({ code: expect.stringMatching(/FEATURE_OFF|STEP_UP_REQUIRED|UNAUTHENTICATED/) });

    expect((await send(a, { toPartyId: a.partyId, amount: ils('100') }, 'gate-self')).body).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect((await send(a, { toPartyId: 'not-a-uuid', amount: ils('100') }, 'gate-uuid')).body).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect((await send(a, { toPartyId: b.partyId, amount: ils('0') }, 'gate-zero')).body).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect((await send(a, { toPartyId: b.partyId, amount: { minor: '100', currency: 'EUR' } }, 'gate-eur')).body).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect((await send(a, { toPartyId: b.partyId, amount: ils('100'), note: 'x'.repeat(141) }, 'gate-note')).body).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect((await send(a, { toPartyId: uuidv7(NOW), amount: ils('100') }, 'gate-nobody')).body).toMatchObject({ status: 404, code: 'NOT_FOUND' });
    expect((await send(a, { toPartyId: stranger.partyId, amount: ils('100') }, 'gate-unverified')).body).toMatchObject({ status: 403, code: 'FORBIDDEN' });
    expect((await send(stranger, { toPartyId: b.partyId, amount: ils('100') }, 'gate-sender-unverified')).body).toMatchObject({ status: 403, code: 'FORBIDDEN' });
    expect((await send(a, { toPartyId: b.partyId, amount: ils('5000') }, 'gate-funds')).body).toMatchObject({ status: 422, code: 'INSUFFICIENT_FUNDS', available: '900' });
    expect((await db.query<{ n: number }>(`select count(*)::int as n from ops.transfer where idempotency_key like 'gate-%' and kind = 'p2p'`)).rows[0]).toEqual({ n: 1 });
  });
});

describe('TST-PAY-006: the receiving currency', () => {
  const MIN = 60_000;

  it('converts at the club rate with the recipient\'s plan markup, in one journal through fx_position; limits judge the sent amount; the SMS names the received amount', async () => {
    await app.services.rates.publishFromPort('USD/ILS', 3_700_000n, NOW);
    const a = await register('+972501000020');
    const b = await register('+972501000021');
    const d = await register('+972501000022');
    await fund(a, 50_000n, 'USD');
    await fund(a, 100_000n);
    await app.services.preferences.set(b.partyId, { receiveCurrency: 'ILS' }, NOW);
    await app.services.preferences.set(d.partyId, { receiveCurrency: 'USD' }, NOW);
    const before = notifySim().sent.length;

    // $100 → ₪370.00 gross at 3.70, less the default 75 bps (₪2.78) → ₪367.22 in B's ILS purse.
    const r = await send(a, { toPartyId: b.partyId, amount: usd('10000') }, 'xccy-send-1');
    expect(r.status).toBe(201);
    expect(r.body).toEqual({ id: expect.any(String), state: 'settled', amount: usd('10000'), received: ils('36722'), rateVersion: 1 });
    expect(await available(a.partyId, 'USD')).toBe(40_000n);
    expect(await available(b.partyId, 'ILS')).toBe(36_722n);
    expect(await available(b.partyId, 'USD')).toBe(0n);
    expect(await postingsOf(settleKey('xccy-send-1'))).toEqual([
      { owner: 'fx_position', currency: 'ILS', amount_minor: '37000' },
      { owner: a.partyId, currency: 'USD', amount_minor: '10000' },
      { owner: 'fee_income', currency: 'ILS', amount_minor: '-278' },
      { owner: 'fx_position', currency: 'USD', amount_minor: '-10000' },
      { owner: b.partyId, currency: 'ILS', amount_minor: '-36722' },
    ]);
    expect(await metadataOf(settleKey('xccy-send-1'))).toMatchObject({ fx_rate_version: 1, fx_markup_bps: 75, rate: '3.700000', sent: usd('10000'), received: ils('36722'), markup: ils('278'), fromPartyId: a.partyId, toPartyId: b.partyId });
    const t = (await app.services.transfers.byKey('xccy-send-1'))!;
    expect(t.conversion).toMatchObject({ received: money(36_722n, 'ILS'), rateVersion: 1, rateScaled: 3_700_000n, markupBps: 75n });
    const sent = notifySim().sent.slice(before);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: b.phone, template: RECEIVED_TEMPLATE, data: { amount: '₪367.22', transferId: t.id } });
    // A replay answers the same priced transfer and moves nothing more.
    expect((await send(a, { toPartyId: b.partyId, amount: usd('10000') }, 'xccy-send-1')).body).toEqual(r.body);
    expect(await available(b.partyId, 'ILS')).toBe(36_722n);

    // The limit is judged and consumed in the sent currency: $300 a month for a new member, $100 of it used.
    expect((await send(a, { toPartyId: b.partyId, amount: usd('25000') }, 'xccy-limit-1')).body).toMatchObject({ status: 422, code: 'LIMIT_EXCEEDED', remaining: '20000', currency: 'USD' });

    // The other direction uses the same rate row inverted: ₪370 → $100.00 gross (0.270270), less $0.75 → $99.25 in D's USD purse.
    const r2 = await send(a, { toPartyId: d.partyId, amount: ils('37000') }, 'xccy-send-2');
    expect(r2.body).toMatchObject({ state: 'settled', amount: ils('37000'), received: usd('9925'), rateVersion: 1 });
    expect(await available(d.partyId, 'USD')).toBe(9_925n);
    expect(await available(d.partyId, 'ILS')).toBe(0n);
    expect(await postingsOf(settleKey('xccy-send-2'))).toEqual([
      { owner: a.partyId, currency: 'ILS', amount_minor: '37000' },
      { owner: 'fx_position', currency: 'USD', amount_minor: '10000' },
      { owner: 'fee_income', currency: 'USD', amount_minor: '-75' },
      { owner: d.partyId, currency: 'USD', amount_minor: '-9925' },
      { owner: 'fx_position', currency: 'ILS', amount_minor: '-37000' },
    ]);
    expect(await metadataOf(settleKey('xccy-send-2'))).toMatchObject({ fx_rate_version: 1, rate: '0.270270' });

    // Same currency as the preference: a plain two-posting send, nothing converted, nothing extra on the body.
    const r3 = await send(a, { toPartyId: b.partyId, amount: ils('1000') }, 'xccy-same-ccy');
    expect(r3.body).toEqual({ id: expect.any(String), state: 'settled', amount: ils('1000') });
    expect(await postingsOf(settleKey('xccy-same-ccy'))).toHaveLength(2);
    expect(await metadataOf(settleKey('xccy-same-ccy'))).not.toHaveProperty('fx_rate_version');
  });

  it('T-0518: the preview prices exactly as the send does, under the bearer alone, and creates nothing', async () => {
    const a = await register('+972501000030');
    const b = await register('+972501000031');
    const c = await register('+972501000032');
    await app.services.preferences.set(b.partyId, { receiveCurrency: 'ILS' }, NOW);
    const preview = (from: Member, body: unknown, token = from.access) => dispatch(app, { method: 'POST', url: '/v1/transfers/preview', headers: { authorization: `Bearer ${token}` }, rawBody: JSON.stringify(body), now: NOW });

    const usdToIls = await preview(a, { toPartyId: b.partyId, amount: usd('10000') });
    expect(usdToIls.status).toBe(200);
    expect(usdToIls.body).toEqual({ amount: usd('10000'), received: ils('36722'), rate: '3.700000', rateVersion: 1 });
    expect((await preview(a, { toPartyId: c.partyId, amount: ils('5000') })).body).toEqual({ amount: ils('5000'), received: ils('5000') });
    expect((await db.query<{ n: number }>(`select count(*)::int as n from ops.transfer where from_party_id = $1`, [a.partyId])).rows[0]).toEqual({ n: 0 });

    // The send lands what the preview said.
    await fund(a, 20_000n, 'USD');
    expect((await send(a, { toPartyId: b.partyId, amount: usd('10000') }, 'xccy-preview-send')).body).toMatchObject({ received: ils('36722'), rateVersion: 1 });

    expect((await preview(a, { toPartyId: a.partyId, amount: usd('100') })).body).toMatchObject({ status: 422, code: 'VALIDATION_FAILED' });
    expect((await preview(a, { toPartyId: uuidv7(NOW), amount: usd('100') })).body).toMatchObject({ status: 404, code: 'NOT_FOUND' });
    expect((await preview(a, { toPartyId: b.partyId, amount: usd('-1') })).body).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect((await dispatch(app, { method: 'POST', url: '/v1/transfers/preview', headers: {}, rawBody: '{}', now: NOW })).status).toBe(401);
    // Twenty minutes on, the port rate has run out: the preview refuses as the send would.
    await expect(app.services.p2p.preview(a.partyId, { toPartyId: b.partyId, amount: usd('10000') }, new Date(NOW.getTime() + 20 * MIN))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
  });

  it('a converted hold is priced when it begins and releases at that price; no valid rate refuses before anything is created', async () => {
    const a = await register('+972501000023');
    const c = await register('+972501000024');
    await fund(a, 50_000n, 'USD');
    await fund(a, 10_000n);
    await app.services.preferences.set(c.partyId, { receiveCurrency: 'ILS' }, NOW);
    const before = notifySim().sent.length;

    // $200 to a new counterparty is over the $150 threshold: held, already priced at version 1 ($200 → ₪740.00 − ₪5.55).
    const r = await send(a, { toPartyId: c.partyId, amount: usd('20000') }, 'xccy-hold-1');
    expect(r.body).toEqual({ id: expect.any(String), state: 'pending_hold', amount: usd('20000'), holdReleasesAt: new Date(NOW.getTime() + HOLD_MS).toISOString(), received: ils('73445'), rateVersion: 1 });
    const purse = (await app.services.accounts.purses(a.partyId)).find((p) => p.currency === 'USD')!;
    expect(purse.available.minor).toBe(30_000n);
    expect(purse.holds.minor).toBe(20_000n);
    expect(await available(c.partyId, 'ILS')).toBe(0n);

    // A new rate (version 2) is published a minute later; the hold keeps its price.
    await app.services.rates.publishFromPort('USD/ILS', 3_800_000n, new Date(NOW.getTime() + MIN));

    // Twenty minutes on, version 2 has run out: a fresh converted send is refused and creates nothing; a same-currency send still goes.
    const stale = new Date(NOW.getTime() + 20 * MIN);
    await expect(app.services.p2p.send(a.partyId, { toPartyId: c.partyId, amount: usd('1000') }, 'xccy-stale', stale)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(await app.services.transfers.byKey('xccy-stale')).toBeUndefined();
    await expect(app.services.p2p.send(a.partyId, { toPartyId: c.partyId, amount: ils('1000') }, 'xccy-stale-ils', stale)).resolves.toMatchObject({ state: 'settled', amount: ils('1000') });

    // Two hours on, the release moves the held dollars through fx_position at version 1, not version 2 and not nothing.
    const later = new Date(NOW.getTime() + HOLD_MS);
    const released = await app.services.p2p.send(a.partyId, { toPartyId: c.partyId, amount: usd('20000') }, 'xccy-hold-1', later);
    expect(released).toEqual({ id: (r.body as { id: string }).id, state: 'settled', amount: usd('20000'), received: ils('73445'), rateVersion: 1 });
    expect(await available(a.partyId, 'USD')).toBe(30_000n);
    expect((await app.services.accounts.purses(a.partyId)).find((p) => p.currency === 'USD')!.holds.minor).toBe(0n);
    expect(await available(c.partyId, 'ILS')).toBe(73_445n + 1_000n);
    expect(await postingsOf(releaseKey('xccy-hold-1'))).toEqual([
      { owner: 'fx_position', currency: 'ILS', amount_minor: '74000' },
      { owner: a.partyId, currency: 'USD', amount_minor: '20000' },
      { owner: 'fee_income', currency: 'ILS', amount_minor: '-555' },
      { owner: 'fx_position', currency: 'USD', amount_minor: '-20000' },
      { owner: c.partyId, currency: 'ILS', amount_minor: '-73445' },
    ]);
    expect(await metadataOf(releaseKey('xccy-hold-1'))).toMatchObject({ fx_rate_version: 1, fx_markup_bps: 75, rate: '3.700000', received: ils('73445') });
    const sent = notifySim().sent.slice(before).filter((n) => n.data['transferId'] === released.id);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: c.phone, data: { amount: '₪734.45' } });
    expect((await app.services.transfers.history(released.id)).map((e) => e.to)).toEqual(['created', 'submitted', 'pending_hold', 'pending', 'settled']);
  });
});

describe('T-0543: a send left in pending is finished once, never posted twice (F09)', () => {
  const MIN = 60_000;
  const journalCount = async (key: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, [key])).rows[0]!.n;
  /** The release dies after the hold left (release_hold applied, settle not): the row stays `pending`. */
  async function crashAtSettle(run: () => Promise<unknown>) {
    const transfers = app.services.transfers;
    const real = transfers.apply.bind(transfers);
    let boom = true;
    transfers.apply = async (id, event, at, extra) => {
      if (event === 'settle' && boom) {
        boom = false;
        throw new Error('db down');
      }
      return real(id, event, at, extra);
    };
    try {
      await expect(run()).rejects.toThrow('db down');
    } finally {
      transfers.apply = real;
    }
  }

  it('a client retry after the crash finishes the send: the recipient is credited once, one release journal, no settle journal, one notification', async () => {
    const a = await register('+972501000090');
    const b = await register('+972501000091');
    await fund(a, 100_000n);
    const key = 'pending-retry-1';
    const body = { toPartyId: b.partyId, amount: ils('60000') };
    const held = await send(a, body, key);
    expect(held.body).toMatchObject({ state: 'pending_hold' });
    const id = (held.body as { id: string }).id;
    const later = new Date(NOW.getTime() + HOLD_MS);
    const before = notifySim().sent.length;
    await crashAtSettle(() => app.services.p2p.send(a.partyId, body, key, later));
    expect((await app.services.transfers.get(id))!.state).toBe('pending');
    // The client retries with the same key.
    const done = await app.services.p2p.send(a.partyId, body, key, later);
    expect(done).toMatchObject({ id, state: 'settled' });
    expect(await available(b.partyId)).toBe(60_000n);
    expect(await available(a.partyId)).toBe(40_000n);
    expect(await journalCount(holdKey(key))).toBe(1);
    expect(await journalCount(releaseKey(key))).toBe(1);
    expect(await journalCount(settleKey(key))).toBe(0);
    expect((await app.services.transfers.history(id)).map((e) => e.to)).toEqual(['created', 'submitted', 'pending_hold', 'pending', 'settled']);
    expect(notifySim().sent.slice(before).filter((n) => n.data['transferId'] === id)).toHaveLength(1);
    // Once more: nothing changes.
    await app.services.p2p.send(a.partyId, body, key, later);
    expect(await available(b.partyId)).toBe(60_000n);
    expect(await journalCount(releaseKey(key))).toBe(1);
  });

  it('the sweep finds a stuck pending send and finishes it with the stored key', async () => {
    const a = await register('+972501000092');
    const b = await register('+972501000093');
    await fund(a, 100_000n);
    const key = 'pending-sweep-1';
    const body = { toPartyId: b.partyId, amount: ils('60000') };
    const id = ((await send(a, body, key)).body as { id: string }).id;
    const later = new Date(NOW.getTime() + HOLD_MS);
    await crashAtSettle(() => app.services.p2p.send(a.partyId, body, key, later));
    const sweepAt = new Date(later.getTime() + 10 * MIN);
    expect((await app.services.p2p.stale(sweepAt, 5 * MIN)).map((t) => t.id)).toContain(id);
    const t = (await app.services.transfers.get(id))!;
    const run = await runSend(app.services.p2p, { fromPartyId: a.partyId, toPartyId: b.partyId, amount: t.amount }, key, sweepAt);
    expect(run.transfer).toMatchObject({ id, state: 'settled' });
    expect(await available(b.partyId)).toBe(60_000n);
    expect(await journalCount(settleKey(key))).toBe(0);
    expect((await app.services.p2p.stale(sweepAt, 5 * MIN)).map((x) => x.id)).not.toContain(id);
  });

  it('a replay after the payee became known does not settle on top of the hold; the release still pays once', async () => {
    const a = await register('+972501000094');
    const b = await register('+972501000095');
    await fund(a, 100_000n);
    const key = 'pending-known-1';
    const body = { toPartyId: b.partyId, amount: ils('60000') };
    const id = ((await send(a, body, key)).body as { id: string }).id;
    // A small send settles, so b is no longer a new counterparty.
    expect((await send(a, { toPartyId: b.partyId, amount: ils('1000') }, 'pending-known-small')).body).toMatchObject({ state: 'settled' });
    // The replay inside the two hours still returns the held send: no settle journal.
    expect(await app.services.p2p.send(a.partyId, body, key, new Date(NOW.getTime() + 10 * MIN))).toMatchObject({ id, state: 'pending_hold' });
    expect(await journalCount(settleKey(key))).toBe(0);
    expect(await app.services.p2p.send(a.partyId, body, key, new Date(NOW.getTime() + HOLD_MS))).toMatchObject({ id, state: 'settled' });
    expect(await journalCount(settleKey(key))).toBe(0);
    expect(await journalCount(releaseKey(key))).toBe(1);
    expect(await available(b.partyId)).toBe(60_000n + 1_000n);
  });

  it('the converted-currency release finishes a pending row too: the member is credited once at the price fixed when it began', async () => {
    const a = await register('+972501000096');
    const c = await register('+972501000097');
    await fund(a, 50_000n, 'USD');
    await app.services.preferences.set(c.partyId, { receiveCurrency: 'ILS' }, NOW);
    const key = 'pending-xccy-1';
    const body = { toPartyId: c.partyId, amount: usd('20000') };
    // The earlier test in this file left the second published rate current from a minute on; price the hold then.
    const at = new Date(NOW.getTime() + 5 * MIN);
    const held = await app.services.p2p.send(a.partyId, body, key, at);
    expect(held).toMatchObject({ state: 'pending_hold', rateVersion: expect.any(Number) });
    const received = BigInt((held as { received: { minor: string } }).received.minor);
    expect(received).toBeGreaterThan(0n);
    const later = new Date(at.getTime() + HOLD_MS);
    await crashAtSettle(() => app.services.p2p.send(a.partyId, body, key, later));
    expect((await app.services.transfers.get(held.id))!.state).toBe('pending');
    expect(await available(c.partyId, 'ILS')).toBe(received); // the release journal already credited it
    expect(await app.services.p2p.send(a.partyId, body, key, later)).toMatchObject({ id: held.id, state: 'settled', received: { minor: received.toString(), currency: 'ILS' } });
    expect(await available(c.partyId, 'ILS')).toBe(received); // the retry added nothing
    expect(await journalCount(releaseKey(key))).toBe(1);
    expect(await journalCount(settleKey(key))).toBe(0);
  });

  it('a hold that went back to the sender (a cancel that died after reversing it) is never paid out to the recipient', async () => {
    const a = await register('+972501000098');
    const b = await register('+972501000099');
    await fund(a, 100_000n);
    const key = 'pending-cancelled-1';
    const body = { toPartyId: b.partyId, amount: ils('60000') };
    const held = await send(a, body, key);
    const id = (held.body as { id: string }).id;
    const t = (await app.services.transfers.get(id))!;
    expect(await available(a.partyId)).toBe(40_000n);
    // The cancel reversed the hold (the money is back with the sender) and died before the transfer was marked cancelled.
    await app.services.ledger.reverse(t.journalId!, `${holdKey(key)}:reversal`);
    expect(await available(a.partyId)).toBe(100_000n);
    // The next run records the cancel (T-1994).
    expect(await app.services.p2p.send(a.partyId, body, key, new Date(NOW.getTime() + HOLD_MS))).toMatchObject({ id, state: 'cancelled' });
    expect(await journalCount(releaseKey(key))).toBe(0);
    expect(await available(b.partyId)).toBe(0n);
    expect(await available(a.partyId)).toBe(100_000n);
  });
});

describe('T-0544: the sender\'s wallet is locked and checked again where the money moves (F13)', () => {
  const input = (from: Member, to: Member, minor: bigint) => ({ fromPartyId: from.partyId, toPartyId: to.partyId, amount: { minor, currency: 'ILS' as const } });
  const journalCount = async (key: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, [key])).rows[0]!.n;

  it('a second full-balance send that got past the pre-checks is refused where it posts: nothing moves, the send ends failed, the wallet is not overdrawn', async () => {
    const a = await register('+972501000110');
    const b = await register('+972501000111');
    const c = await register('+972501000112');
    await fund(a, 40_000n);
    // Two sends of the whole balance, both through begin (so both passed the pre-checks of send(), which a race does too).
    expect((await send(a, { toPartyId: b.partyId, amount: ils('40000') }, 'lock-first-1')).body).toMatchObject({ state: 'settled' });
    await expect(runSend(app.services.p2p, input(a, c, 40_000n), 'lock-second-1', NOW)).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
    const t = (await app.services.transfers.byKey('lock-second-1'))!;
    expect(t).toMatchObject({ state: 'failed', failureCode: 'INSUFFICIENT_FUNDS' });
    expect(await journalCount(settleKey('lock-second-1'))).toBe(0);
    expect(await available(a.partyId)).toBe(0n);
    expect(await available(b.partyId)).toBe(40_000n);
    expect(await available(c.partyId)).toBe(0n);
    // A retry with the same key does not post it later either.
    await expect(app.services.p2p.send(a.partyId, { toPartyId: c.partyId, amount: ils('40000') }, 'lock-second-1', NOW)).resolves.toMatchObject({ state: 'failed' });
    expect(await available(a.partyId)).toBe(0n);
  });

  it('a held send (new pair over the threshold) is refused the same way when the wallet is already spent', async () => {
    const a = await register('+972501000113');
    const b = await register('+972501000114');
    await fund(a, 60_000n);
    // Spend 20,000 first so the 60,000 hold no longer fits.
    expect((await send(a, { toPartyId: b.partyId, amount: ils('20000') }, 'lock-spend-1')).body).toMatchObject({ state: 'settled' });
    const c = await register('+972501000115');
    await expect(runSend(app.services.p2p, input(a, c, 60_000n), 'lock-hold-1', NOW)).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
    expect(await app.services.transfers.byKey('lock-hold-1')).toMatchObject({ state: 'failed', failureCode: 'INSUFFICIENT_FUNDS' });
    expect(await available(a.partyId)).toBe(40_000n);
    expect((await app.services.accounts.purses(a.partyId)).find((p) => p.currency === 'ILS')!.holds.minor).toBe(0n);
  });

  it('the monthly limit holds across sends begun together: counted in creation order, the one that would pass the cap is refused, whichever posts first', async () => {
    const a = await register('+972501000116');
    const [b, c, d] = [await register('+972501000117'), await register('+972501000118'), await register('+972501000119')];
    await fund(a, 300_000n);
    // The new tier may send 100,000 (₪1,000) a month. Three sends of 50,000 are begun (all passed send()'s check), then posted out of order.
    const p2p = app.services.p2p;
    const at = (n: number) => new Date(NOW.getTime() + n * 1_000);
    const [ta, tb, tc] = [
      await p2p.begin(input(a, b, 50_000n), 'lock-lim-a', at(1)),
      await p2p.begin(input(a, c, 50_000n), 'lock-lim-b', at(2)),
      await p2p.begin(input(a, d, 50_000n), 'lock-lim-c', at(3)),
    ];
    expect([ta.state, tb.state, tc.state]).toEqual(['created', 'created', 'created']);
    // The third, posting first, counts the two begun before it and is refused.
    await expect(runSend(p2p, input(a, d, 50_000n), 'lock-lim-c', at(4))).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' });
    expect(await app.services.transfers.byKey('lock-lim-c')).toMatchObject({ state: 'failed', failureCode: 'LIMIT_EXCEEDED' });
    // The first two together are exactly the cap.
    expect((await runSend(p2p, input(a, b, 50_000n), 'lock-lim-a', at(5))).transfer.state).toBe('settled');
    expect((await runSend(p2p, input(a, c, 50_000n), 'lock-lim-b', at(6))).transfer.state).toBe('settled');
    expect(await available(a.partyId)).toBe(200_000n);
    expect(await available(d.partyId)).toBe(0n);
  });
  it('the monthly limit also holds on the hold path: a new-pair send over the threshold, begun after another, is refused where it holds', async () => {
    const a = await register('+972501000120');
    const [b, c] = [await register('+972501000121'), await register('+972501000122')];
    await fund(a, 300_000n);
    const p2p = app.services.p2p;
    const at = (n: number) => new Date(NOW.getTime() + n * 1_000);
    await p2p.begin(input(a, b, 60_000n), 'lock-hlim-a', at(1));
    await p2p.begin(input(a, c, 60_000n), 'lock-hlim-b', at(2));
    // The later one holds first, counts the earlier one begun before it (120,000 > the 100,000 cap) and is refused.
    await expect(runSend(p2p, input(a, c, 60_000n), 'lock-hlim-b', at(3))).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' });
    expect(await app.services.transfers.byKey('lock-hlim-b')).toMatchObject({ state: 'failed', failureCode: 'LIMIT_EXCEEDED' });
    expect((await app.services.accounts.purses(a.partyId)).find((x) => x.currency === 'ILS')!.holds.minor).toBe(0n);
  });
});


describe('one outcome per request: the posting transaction (T-1885, REQ-PAY-004, REQ-LED-001)', () => {
  const rowOf = async (id: string) => (await app.services.requests.get(id))!;
  const journalsOf = async (key: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ledger.journal where idempotency_key in ($1, $2)`, [settleKey(key), holdKey(key)])).rows[0]!.n;
  const input = (from: string, to: string, minor: bigint, currency: 'ILS' | 'USD' = 'ILS') => ({ fromPartyId: from, toPartyId: to, amount: money(minor, currency) });
  let phone = 800;
  const next = () => register(`+972501000${++phone}`);
  const request = async (requester: Member, payer: Member, amount: { minor: string; currency: string }) => app.services.requests.create(requester.partyId, { payerPartyId: payer.partyId, amount }, `t1885-${requester.partyId}-${++phone}`, NOW);

  it('an instant send marks its request paid with the transfer, in the posting transaction', async () => {
    const [a, b] = [await next(), await next()];
    await fund(b, 20_000n);
    const req = await request(a, b, ils('5000'));
    const run = await runSend(app.services.p2p, input(b.partyId, a.partyId, 5_000n), payKey(req.id), NOW);
    expect(run.transfer.state).toBe('settled');
    expect(await rowOf(req.id)).toMatchObject({ status: 'paid', transferId: run.transfer.id });
  });

  it('a converted send marks its request paid', async () => {
    const [a, b] = [await next(), await next()];
    await app.services.preferences.set(a.partyId, { receiveCurrency: 'ILS' }, NOW);
    await app.services.rates.publishFromPort('USD/ILS', 3_700_000n, NOW);
    await fund(b, 20_000n, 'USD');
    const req = await request(a, b, usd('5000'));
    const run = await runSend(app.services.p2p, input(b.partyId, a.partyId, 5_000n, 'USD'), payKey(req.id), NOW);
    expect(run.transfer).toMatchObject({ state: 'settled', conversion: expect.anything() });
    expect(await rowOf(req.id)).toMatchObject({ status: 'paid', transferId: run.transfer.id });
  });

  it('a failure after the request update rolls back the request and the journal together', async () => {
    const [a, b] = [await next(), await next()];
    await fund(b, 20_000n);
    const req = await request(a, b, ils('5000'));
    const spy = vi.spyOn(app.services.p2pLimits, 'recheck').mockRejectedValueOnce(new Error('injected'));
    await expect(runSend(app.services.p2p, input(b.partyId, a.partyId, 5_000n), payKey(req.id), NOW)).rejects.toThrow('injected');
    spy.mockRestore();
    expect(await rowOf(req.id)).toMatchObject({ status: 'open' });
    expect(await journalsOf(payKey(req.id))).toBe(0);
    expect(await available(b.partyId)).toBe(20_000n);
  });

  it('a send interrupted before the post and resumed after a decline posts nothing and ends failed', async () => {
    const [a, b] = [await next(), await next()];
    await fund(b, 20_000n);
    const req = await request(a, b, ils('5000'));
    const key = payKey(req.id);
    const spy = vi.spyOn(app.services.p2p, 'post').mockRejectedValueOnce(new Error('process died'));
    await expect(runSend(app.services.p2p, input(b.partyId, a.partyId, 5_000n), key, NOW)).rejects.toThrow('process died');
    spy.mockRestore();
    await app.services.requests.decline(b.partyId, req.id, NOW);
    await expect(runSend(app.services.p2p, input(b.partyId, a.partyId, 5_000n), key, NOW)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', extra: { requestStatus: 'declined' } });
    expect(await app.services.transfers.byKey(key)).toMatchObject({ state: 'failed', failureCode: 'REQUEST_CLOSED' });
    expect(await journalsOf(key)).toBe(0);
    expect(await available(b.partyId)).toBe(20_000n);
    expect(await rowOf(req.id)).toMatchObject({ status: 'declined' });
  });

  it('a send resumed after its request\'s time has passed posts nothing', async () => {
    const [a, b] = [await next(), await next()];
    await fund(b, 20_000n);
    const req = await request(a, b, ils('5000'));
    const key = payKey(req.id);
    const spy = vi.spyOn(app.services.p2p, 'post').mockRejectedValueOnce(new Error('process died'));
    await expect(runSend(app.services.p2p, input(b.partyId, a.partyId, 5_000n), key, NOW)).rejects.toThrow('process died');
    spy.mockRestore();
    await expect(runSend(app.services.p2p, input(b.partyId, a.partyId, 5_000n), key, new Date(NOW.getTime() + REQUEST_TTL_MS))).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', extra: { requestStatus: 'expired' } });
    expect(await journalsOf(key)).toBe(0);
    expect(await available(b.partyId)).toBe(20_000n);
  });

  it('a request already paid by this same transfer is not a refusal; by another it is', async () => {
    const [a, b] = [await next(), await next()];
    await fund(b, 20_000n);
    const req = await request(a, b, ils('5000'));
    const key = payKey(req.id);
    const run = await runSend(app.services.p2p, input(b.partyId, a.partyId, 5_000n), key, NOW);
    const t = (await app.services.transfers.get(run.transfer.id))!;
    await expect(db.transaction((tx) => claimRequest(tx, t, key, NOW))).resolves.toBeUndefined();
    await expect(db.transaction((tx) => claimRequest(tx, { ...t, id: uuidv7(NOW) }, key, NOW))).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', extra: { requestStatus: 'paid' } });
  });

  it('a send interrupted after the settle journal is finished from that journal', async () => {
    const [a, b] = [await next(), await next()];
    await fund(b, 20_000n);
    const req = await request(a, b, ils('5000'));
    const key = payKey(req.id);
    const spy = vi.spyOn(app.services.p2p, 'settle').mockRejectedValueOnce(new Error('process died'));
    await expect(runSend(app.services.p2p, input(b.partyId, a.partyId, 5_000n), key, NOW)).rejects.toThrow('process died');
    spy.mockRestore();
    // Claimed with the journal; it reads paid once the transfer is settled (T-2101).
    const claimed = (await app.services.transfers.byKey(key))!.id;
    expect(await rowOf(req.id)).toMatchObject({ status: 'open', transferId: claimed });
    expect((await runSend(app.services.p2p, input(b.partyId, a.partyId, 5_000n), key, NOW)).transfer.state).toBe('settled');
    expect(await rowOf(req.id)).toMatchObject({ status: 'paid', transferId: claimed });
    expect(await journalsOf(key)).toBe(1);
    expect(await available(b.partyId)).toBe(15_000n);
  });

  it.each(['payer', 'recipient', 'amount', 'currency'] as const)('a transfer whose %s is not the request\'s is an ordinary send and leaves the request open', async (field) => {
    const [a, b, c] = [await next(), await next(), await next()];
    await fund(b, 20_000n);
    await fund(b, 20_000n, 'USD');
    await fund(c, 20_000n);
    const req = await request(a, b, ils('5000'));
    const sent = {
      payer: input(c.partyId, a.partyId, 5_000n),
      recipient: input(b.partyId, c.partyId, 5_000n),
      amount: input(b.partyId, a.partyId, 4_999n),
      currency: input(b.partyId, a.partyId, 5_000n, 'USD'),
    }[field];
    expect((await runSend(app.services.p2p, sent, payKey(req.id), NOW)).transfer.state).toBe('settled');
    expect(await rowOf(req.id)).toMatchObject({ status: 'open' });
  });

  it('nothing is posted or held for any send that has already ended', async () => {
    const [a, b] = [await next(), await next()];
    await fund(b, 90_000n);
    const key = `ended-${b.partyId}`;
    const submitted = await app.services.p2p.submit(await app.services.p2p.begin(input(b.partyId, a.partyId, 60_000n), key, NOW), NOW);
    await app.services.transfers.apply(submitted.id, 'fail', NOW, { failureCode: 'INSUFFICIENT_FUNDS' });
    await expect(app.services.p2p.post(submitted, key, NOW)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    await expect(app.services.p2p.hold(submitted, key, NOW)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await journalsOf(key)).toBe(0);
    expect(await available(b.partyId)).toBe(90_000n);
  });

  it('nothing is posted for a transfer that has already ended', async () => {
    const [a, b] = [await next(), await next()];
    await fund(b, 20_000n);
    const req = await request(a, b, ils('5000'));
    const key = payKey(req.id);
    const submitted = await app.services.p2p.submit(await app.services.p2p.begin(input(b.partyId, a.partyId, 5_000n), key, NOW), NOW);
    await app.services.transfers.apply(submitted.id, 'fail', NOW, { failureCode: 'REQUEST_CLOSED' });
    await expect(app.services.p2p.post(submitted, key, NOW)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await journalsOf(key)).toBe(0);
    expect(await rowOf(req.id)).toMatchObject({ status: 'open' });
  });
});

describe('T-1845: the money received text is in the recipient\'s language (REQ-NOT-001)', () => {
  const chose = (partyId: string, language: 'en' | 'he') => new PostgresPreferenceStore(db).set(partyId, { language }, new Date());
  async function consented(partyId: string, locale: 'en' | 'he') {
    await db.query(`insert into legal.document_version (doc_key, version, title_en, title_he, body_en, body_he, hash, material, published_by, effective_at, published_at) values ('terms', 1, 'T', 'T', 'b', 'b', 'h', true, $1, $2, $2) on conflict do nothing`, [uuidv7(), new Date('2026-10-01T00:00:00Z')]);
    await db.query(`insert into legal.consent (id, party_id, doc_key, version, hash, device_id, ip, locale, accepted_at) values ($1, $2, 'terms', 1, 'h', 'd1', null, $3, $4)`, [uuidv7(), partyId, locale, new Date('2026-10-02T00:00:00Z')]);
  }
  let seq = 0;
  async function pair() {
    const a = await register(`+97250188${String(1000 + seq++)}`);
    const b = await register(`+97250188${String(1000 + seq++)}`);
    await fund(a, 10_000n);
    return { a, b };
  }
  const toldTo = (m: Member) => notifySim().sent.filter((n) => n.to === m.phone && n.template === RECEIVED_TEMPLATE);
  const sendTo = async (a: Member, b: Member) => expect((await send(a, { toPartyId: b.partyId, amount: ils('1000') }, `lang-send-${seq++}`)).status).toBe(201);

  it('a member who chose Hebrew gets Hebrew', async () => {
    const { a, b } = await pair();
    await chose(b.partyId, 'he');
    await sendTo(a, b);
    expect(toldTo(b).map((n) => n.locale)).toEqual(['he']);
  });

  it('a member with a Hebrew consent and no choice gets Hebrew', async () => {
    const { a, b } = await pair();
    await consented(b.partyId, 'he');
    await sendTo(a, b);
    expect(toldTo(b).map((n) => n.locale)).toEqual(['he']);
  });

  it('a member with neither gets English', async () => {
    const { a, b } = await pair();
    await sendTo(a, b);
    expect(toldTo(b).map((n) => n.locale)).toEqual(['en']);
  });

  it('the recipient\'s language is used, not the sender\'s', async () => {
    const first = await pair();
    await chose(first.a.partyId, 'he');
    await sendTo(first.a, first.b);
    expect(toldTo(first.b).map((n) => n.locale)).toEqual(['en']);
    const second = await pair();
    await chose(second.a.partyId, 'en');
    await chose(second.b.partyId, 'he');
    await sendTo(second.a, second.b);
    expect(toldTo(second.b).map((n) => n.locale)).toEqual(['he']);
  });

  it('a failed language read still sends, in English', async () => {
    const { a, b } = await pair();
    await chose(b.partyId, 'he');
    const query = db.query.bind(db);
    let failed = 0;
    const spy = vi.spyOn(db, 'query').mockImplementation(((...args: Parameters<typeof query>) => {
      if (!String(args[0]).includes('join notify.preference')) return query(...args);
      failed += 1;
      return Promise.reject(new Error('read failed'));
    }) as typeof db.query);
    try {
      await sendTo(a, b);
    } finally {
      spy.mockRestore();
    }
    expect(failed).toBe(1);
    expect(toldTo(b).map((n) => n.locale)).toEqual(['en']);
  });

  it('a replay after a language change sends nothing', async () => {
    const { a, b } = await pair();
    const key = `lang-replay-${seq++}`;
    const body = { toPartyId: b.partyId, amount: ils('1000') };
    expect((await send(a, body, key)).status).toBe(201);
    await chose(b.partyId, 'he');
    expect((await send(a, body, key)).status).toBeLessThan(300);
    await app.services.p2p.notify((await app.services.transfers.byKey(key))!, key, NOW);
    expect(toldTo(b).map((n) => n.locale)).toEqual(['en']);
  });
});

describe('T-1848: the money received text carries the amount as text (REQ-NOT-001)', () => {
  let seq = 0;
  const texts = { en: { ILS: '\u20aa1,234.50', USD: '$1,234.50', converted: '\u20aa367.22' }, he: { ILS: '\u20671,234.50\u00a0\u20aa\u2069', USD: '\u20671,234.50\u00a0$\u2069', converted: '\u2067367.22\u00a0\u20aa\u2069' } } as const;
  /** A settled send as the workflow leaves it, told to its recipient. */
  async function told(language: 'en' | 'he', amount: Money, received?: Money) {
    const [a, b] = [await register(`+97250189${String(1000 + seq++)}`), await register(`+97250189${String(1000 + seq++)}`)];
    await new PostgresPreferenceStore(db).set(b.partyId, { language }, new Date());
    const t = { id: uuidv7(NOW), fromPartyId: a.partyId, toPartyId: b.partyId, amount, ...(received ? { conversion: { received } } : {}) } as unknown as Transfer;
    await app.services.p2p.notify(t, `amount-notice-${seq}`, NOW);
    const sent = notifySim().sent.filter((n) => n.to === b.phone);
    expect(sent).toHaveLength(1);
    return { data: sent[0]!.data, id: t.id };
  }

  it.each(['en', 'he'] as const)('the text carries the formatted amount and no minor units (%s)', async (language) => {
    for (const currency of ['ILS', 'USD'] as const) {
      const { data, id } = await told(language, money(123_450n, currency));
      expect(data).toEqual({ amount: texts[language][currency], transferId: id });
    }
  });

  it.each(['en', 'he'] as const)('a converted payment shows the amount received, in its own currency (%s)', async (language) => {
    const { data, id } = await told(language, money(10_000n, 'USD'), money(36_722n, 'ILS'));
    expect(data).toEqual({ amount: texts[language].converted, transferId: id });
  });

  it('a notice that cannot be made leaves the settled send as its answer', async () => {
    const [a, b] = [await register(`+97250189${String(1000 + seq++)}`), await register(`+97250189${String(1000 + seq++)}`)];
    await fund(a, 10_000n);
    const p2p = app.services.p2p;
    const negative = Object.assign(Object.create(p2p) as typeof p2p, { notify: (t: Transfer, key: string, now: Date) => p2p.notify({ ...t, amount: money(-1n, 'ILS') }, key, now) });
    const r = await runSend(negative, { fromPartyId: a.partyId, toPartyId: b.partyId, amount: money(5_000n, 'ILS') }, `amount-negative-${seq}`, NOW);
    expect(r).toMatchObject({ notified: false, transfer: { state: 'settled' } });
    expect(await available(b.partyId)).toBe(5_000n);
    expect(notifySim().sent.filter((n) => n.to === b.phone)).toEqual([]);
  });
});

describe('T-1853: the money received text goes through the notice gate (REQ-NOT-001, TST-NOT-001)', () => {
  const NIGHT = new Date('2026-11-10T00:00:00Z'); // 02:00 in Israel
  const MORNING = new Date('2026-11-10T05:00:00Z'); // 07:00
  let at = NIGHT;
  let night: App;
  let seq = 0;
  beforeAll(async () => {
    night = createApp({ db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', identity: app.services.identity, clock: () => at, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'p2p.enabled': true }) });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    at = NIGHT;
    // A text no test of this block waits for any more is not left for the next one.
    await db.query(`update notify.queued_notice set state = 'dropped', data = '{}', amount_minor = null, currency = null, done_at = now() where state = 'queued'`);
  });
  async function pair() {
    const [a, b] = [await register(`+97250185${String(1000 + seq++)}`), await register(`+97250185${String(1000 + seq++)}`)];
    await fund(a, 10_000n);
    return { a, b };
  }
  const freshKey = () => `gate-send-${++seq}`;
  const pay = (a: Member, b: Member, key: string) => night.services.p2p.send(a.partyId, { toPartyId: b.partyId, amount: ils('1000') }, key, at);
  /** The calls made to the port: the simulator answers a repeated key by itself. */
  const port = () => vi.spyOn(notifySim(), 'send');
  const queued = async (m: Member) => (await db.query<{ state: string; release_at: Date; idempotency_key: string; amount_minor: string }>(`select state, release_at, idempotency_key, amount_minor::text from notify.queued_notice where party_id = $1`, [m.partyId])).rows;
  const release = (now: Date) => night.services.noticeGate.release((at = now), 50);

  it('money received at 02:00 is told by text after quiet hours end, once', async () => {
    const { a, b } = await pair();
    const calls = port();
    const key = freshKey();
    expect(await pay(a, b, key)).toMatchObject({ state: 'settled' });
    expect(await available(b.partyId)).toBe(1_000n);
    expect(calls).not.toHaveBeenCalled();
    expect(await queued(b)).toEqual([{ state: 'queued', release_at: MORNING, idempotency_key: `${key}:notify`, amount_minor: '1000' }]);
    expect(await release(new Date(MORNING.getTime() - 1))).toEqual([]);
    expect(await release(MORNING)).toMatchObject([{ template: RECEIVED_TEMPLATE, outcome: 'sent' }]);
    expect(await release(new Date(MORNING.getTime() + 86_400_000))).toEqual([]);
    const { id } = (await app.services.transfers.byKey(key))!;
    expect(calls.mock.calls).toEqual([[{ channel: 'sms', to: b.phone, template: RECEIVED_TEMPLATE, locale: 'en', data: { transferId: id, amount: '\u20aa10.00' }, category: 'money' }, `${key}:notify`]]);
  });

  it('a recipient who turned money messages off is not told and the payment is unchanged', async () => {
    const { a, b } = await pair();
    await new PostgresPreferenceStore(db).set(b.partyId, { optOut: ['money'] }, NOW);
    const calls = port();
    for (const now of [NIGHT, NOW]) {
      at = now;
      const run = await runSend(night.services.p2p, { fromPartyId: a.partyId, toPartyId: b.partyId, amount: money(1_000n, 'ILS') }, freshKey(), now);
      expect(run).toMatchObject({ notified: false, transfer: { state: 'settled' } });
    }
    expect([await available(a.partyId), await available(b.partyId)]).toEqual([8_000n, 2_000n]);
    expect(calls).not.toHaveBeenCalled();
    expect(await queued(b)).toEqual([]);
  });

  it.each([['at noon', NOW], ['at 02:00', NIGHT]] as const)('a replayed send tells once (%s)', async (_when, now) => {
    const { a, b } = await pair();
    const calls = port();
    const key = freshKey();
    at = now;
    for (let i = 0; i < 3; i += 1) expect(await pay(a, b, key)).toMatchObject({ state: 'settled' });
    // The step itself again, as a run that did not record its end would do.
    const t = (await app.services.transfers.byKey(key))!;
    expect(await night.services.p2p.notify(t, key, at)).toBe(true);
    await release(new Date(NOW.getTime() + 60_000));
    expect(await night.services.p2p.notify(t, key, at)).toBe(true);
    expect(calls).toHaveBeenCalledTimes(1);
    expect(await queued(b)).toMatchObject([{ state: 'sent' }]);
  });

  it('a gate failure leaves the payment settled, and is one line with the template and nothing else', async () => {
    const { a, b } = await pair();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const gate = vi.spyOn(night.services.noticeGate, 'send').mockRejectedValue(new Error(`no route to ${b.phone}`));
    const key = freshKey();
    const run = await runSend(night.services.p2p, { fromPartyId: a.partyId, toPartyId: b.partyId, amount: money(1_000n, 'ILS') }, key, at);
    expect(run).toMatchObject({ notified: false, replayed: false, transfer: { state: 'settled' } });
    expect(await pay(a, b, key)).toMatchObject({ state: 'settled' });
    expect([await available(a.partyId), await available(b.partyId)]).toEqual([9_000n, 1_000n]);
    expect(gate).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls).toEqual([[JSON.stringify({ level: 'warn', event: 'notice_not_sent', template: RECEIVED_TEMPLATE })]]);
  });

  it('the money has moved, and no transaction is open, when the gate is asked', async () => {
    const { a, b } = await pair();
    let open = 0;
    const transaction = db.transaction.bind(db);
    vi.spyOn(db, 'transaction').mockImplementation(async (fn) => {
      open += 1;
      try {
        return await transaction(fn);
      } finally {
        open -= 1;
      }
    });
    const seen: unknown[] = [];
    vi.spyOn(night.services.noticeGate, 'send').mockImplementation(async () => {
      seen.push([open, await available(b.partyId)]);
      return { action: 'sent' };
    });
    await pay(a, b, freshKey());
    expect(seen).toEqual([[0, 1_000n]]);
  });

  it('a text the provider did not take is told by a later release, once', async () => {
    const { a, b } = await pair();
    at = NOW;
    const calls = port().mockRejectedValueOnce(new Error('down'));
    expect(await pay(a, b, freshKey())).toMatchObject({ state: 'settled' });
    expect(await queued(b)).toMatchObject([{ state: 'queued' }]);
    expect(await release(new Date(NOW.getTime() + 5 * 60_000))).toMatchObject([{ outcome: 'sent' }]);
    expect(await release(new Date(NOW.getTime() + 86_400_000))).toEqual([]);
    expect(calls).toHaveBeenCalledTimes(2);
  });

  it('an Idempotency-Key of any characters still tells the recipient, once', async () => {
    const { a, b } = await pair();
    at = NOW;
    const calls = port();
    for (const key of [`noa@example.com/${++seq}`, `+972501234567-${++seq}`]) for (let i = 0; i < 2; i += 1) expect(await pay(a, b, key)).toMatchObject({ state: 'settled' });
    expect(calls).toHaveBeenCalledTimes(2);
    for (const [, key] of calls.mock.calls) expect(key).toMatch(/^transfer\.[0-9a-f-]{36}:notify$/);
  });
});

describe('one answer per key (T-1993, REQ-PAY-005)', () => {
  type Answer = Awaited<ReturnType<P2pSendService['send']>>;
  type Step = 'eligible' | 'begin' | 'submit' | 'shouldHold' | 'post' | 'hold' | 'settle';
  const RUN_STEPS: readonly Step[] = ['begin', 'submit', 'shouldHold', 'post', 'hold', 'settle'];
  let seq = 0;
  const next = () => register(`+97250199${String(1000 + seq++)}`);
  const freshKey = () => `one-answer-${++seq}`;
  const input = (from: Member, to: Member, minor: bigint, currency: 'ILS' | 'USD' = 'ILS') => ({ fromPartyId: from.partyId, toPartyId: to.partyId, amount: money(minor, currency) });
  const p2p = () => app.services.p2p;
  const byKey = async (key: string) => (await app.services.transfers.byKey(key))!;
  const statesOf = async (key: string) => (await app.services.transfers.history((await byKey(key)).id)).map((e) => e.to);
  const journalsOf = async (key: string) => (await db.query<{ k: string }>(`select idempotency_key as k from ledger.journal where idempotency_key like $1 order by 1`, [`${key}:%`])).rows.map((r) => r.k);
  const purseOf = async (m: Member) => {
    const p = (await app.services.accounts.purses(m.partyId)).find((x) => x.currency === 'ILS')!;
    return { available: p.available.minor, holds: p.holds.minor };
  };
  const credit = async (m: Member, minor: bigint) => {
    const wallet = await app.services.accounts.memberAccount(m.partyId, 'wallet', 'ILS');
    const partner = await app.services.accounts.systemAccount('partner_settlement', 'ILS');
    await app.services.ledger.post({ idempotencyKey: `credit-${++seq}`, kind: 'load', postings: [{ accountId: partner, currency: 'ILS', amountMinor: minor }, { accountId: wallet, currency: 'ILS', amountMinor: -minor }] });
  };
  /** The calls made to the port, not what the simulator keeps: it answers a repeated key by itself. */
  function port() {
    const spy = vi.spyOn(notifySim(), 'send');
    return { told: async (key: string) => { const id = (await byKey(key)).id; return spy.mock.calls.filter(([n]) => n.data['transferId'] === id).length; }, restore: () => spy.mockRestore() };
  }

  interface Stepped<T> {
    result: Promise<T>;
    /** Does the run's next step; false once the run has answered. */
    next(): Promise<boolean>;
    /** Goes on until the run is about to do `step`, or has answered. */
    until(step: Step): Promise<void>;
  }
  /** A run whose every step waits to be let through, so another run can go ahead between any two of them. */
  function stepped<T>(start: (svc: P2pSendService) => Promise<T>, steps: readonly Step[] = RUN_STEPS): Stepped<T> {
    type Asked = { step: Step; go: () => Promise<void> } | undefined;
    const asks: Asked[] = [];
    let wake = () => {};
    const ask = (a: Asked) => { asks.push(a); wake(); };
    const peek = async (): Promise<Asked> => {
      while (asks.length === 0) await new Promise<void>((r) => (wake = r));
      return asks[0];
    };
    const real = p2p();
    const svc = Object.create(real) as P2pSendService;
    for (const step of steps) {
      const fn = (real[step] as (...a: unknown[]) => Promise<unknown>).bind(real);
      Object.defineProperty(svc, step, { value: (...args: unknown[]) => new Promise((res, rej) => ask({ step, go: () => fn(...args).then(res, rej) })) });
    }
    const result = start(svc);
    result.then(() => ask(undefined), () => ask(undefined));
    const next = async () => {
      const a = await peek();
      if (!a) return false;
      asks.shift();
      await a.go();
      return true;
    };
    return { result, next, until: async (step) => { while ((await peek()) && (await peek())!.step !== step) await next(); } };
  }
  const finish = async <T>(r: Stepped<T>): Promise<T> => {
    while (await r.next());
    return r.result;
  };
  /** Every order of `a` steps of the first run and `b` of the second in which the first begins. */
  function orders(a: number, b: number): string[] {
    const rest = (x: number, y: number): string[] => (x === 0 ? ['2'.repeat(y)] : y === 0 ? ['1'.repeat(x)] : [...rest(x - 1, y).map((o) => `1${o}`), ...rest(x, y - 1).map((o) => `2${o}`)]);
    return rest(a - 1, b).map((o) => `1${o}`);
  }
  async function interleave(order: string, start: (svc: SendActivities) => Promise<SendRun>): Promise<[SendRun, SendRun]> {
    const runs = [stepped(start), stepped(start)] as const;
    for (const who of order) await runs[who === '1' ? 0 : 1].next();
    let [one, two] = [true, true];
    while (one || two) {
      one = await runs[0].next();
      two = await runs[1].next();
    }
    return Promise.all([runs[0].result, runs[1].result]);
  }

  it('two runs of a send that settles, in every order of their steps: one transfer, one journal, one text, one answer', async () => {
    const [a, b] = [await next(), await next()];
    await credit(a, 50_000n);
    const texts = port();
    try {
      let left = 50_000n;
      for (const order of orders(5, 5)) {
        const key = freshKey();
        const [r1, r2] = await interleave(order, (svc) => runSend(svc, input(a, b, 100n), key, NOW));
        expect(r1.transfer, order).toEqual(r2.transfer);
        expect(r1.transfer.state, order).toBe('settled');
        expect(await statesOf(key), order).toEqual(['created', 'submitted', 'settled']);
        expect(await journalsOf(key), order).toEqual([settleKey(key)]);
        expect([r1, r2].filter((r) => r.notified), order).toHaveLength(1);
        expect([r1, r2].find((r) => !r.notified), order).toMatchObject({ replayed: true, held: false });
        expect(await texts.told(key), order).toBe(1);
        expect(await available(a.partyId), order).toBe((left -= 100n));
      }
    } finally {
      texts.restore();
    }
  }, 90_000);

  it('two runs of a send that waits, in every order of their steps: one transfer, one hold, no text, one answer', async () => {
    const [a, b] = [await next(), await next()];
    await credit(a, 60_000n);
    const texts = port();
    try {
      for (const order of orders(4, 4)) {
        const key = freshKey();
        const [r1, r2] = await interleave(order, (svc) => runSend(svc, input(a, b, 60_000n), key, NOW));
        expect(r1.transfer, order).toEqual(r2.transfer);
        expect(r1.transfer, order).toMatchObject({ state: 'pending_hold', holdReleasesAt: new Date(NOW.getTime() + HOLD_MS).toISOString() });
        expect(await statesOf(key), order).toEqual(['created', 'submitted', 'pending_hold']);
        expect(await journalsOf(key), order).toEqual([holdKey(key)]);
        expect([r1, r2].filter((r) => r.held), order).toHaveLength(1);
        expect([r1, r2].find((r) => !r.held), order).toMatchObject({ replayed: true, notified: false });
        expect(await texts.told(key), order).toBe(0);
        expect(await purseOf(a), order).toEqual({ available: 0n, holds: 60_000n });
        await p2p().cancel(a.partyId, r1.transfer.id, NOW);
      }
    } finally {
      texts.restore();
    }
  }, 90_000);

  it.each([
    ['hold', 'settle'],
    ['settle', 'hold'],
  ] as const)('a run that chose to %s goes on from the %s journal the other run posted', async (mine, theirs) => {
    const [a, b] = [await next(), await next()];
    await credit(a, 200_000n);
    const key = freshKey();
    const body = input(a, b, 60_000n);
    await p2p().submit(await p2p().begin(body, key, NOW), NOW);
    const chose = (svc: P2pSendService, wait: boolean) => Object.defineProperty(svc, 'shouldHold', { value: vi.fn(p2p().shouldHold.bind(p2p())).mockResolvedValueOnce(wait) });
    const first = stepped((svc) => runSend(chose(svc, mine === 'hold'), body, key, NOW), ['begin', 'submit', 'post', 'hold', 'settle']);
    await first.until(mine === 'hold' ? 'hold' : 'post');
    // Both began at `submitted`; the other run has posted its journal and has not moved the transfer yet.
    const second = stepped((svc) => runSend(chose(svc, theirs === 'hold'), body, key, NOW), ['begin', 'submit', 'post', 'hold', 'settle']);
    if (theirs === 'settle') await second.until('settle');
    else {
      const apply = vi.spyOn(app.services.transfers, 'apply').mockRejectedValueOnce(new Error('process died'));
      await expect(finish(second)).rejects.toThrow('process died');
      apply.mockRestore();
    }
    expect((await byKey(key)).state).toBe('submitted');
    const r1 = await finish(first);
    if (theirs === 'settle') expect((await finish(second)).transfer).toEqual(r1.transfer);
    expect(r1.transfer.state).toBe(theirs === 'hold' ? 'pending_hold' : 'settled');
    expect(await journalsOf(key)).toEqual([theirs === 'hold' ? holdKey(key) : settleKey(key)]);
  });

  describe('a run refused under the lock never ends the other run\'s transfer', () => {
    /** Runs `between` after the first run was refused for funds and before it would end the transfer. */
    async function refusedThen(body: ReturnType<typeof input>, key: string, between: () => Promise<unknown>): Promise<SendRun> {
      const { transfers } = app.services;
      const apply = transfers.apply.bind(transfers);
      let refused = 0;
      const spy = vi.spyOn(transfers, 'apply').mockImplementation(async (id, event, ...rest) => {
        if (event === 'fail' && refused++ === 0) await between();
        return apply(id, event, ...rest);
      });
      try {
        return await runSend(p2p(), body, key, NOW);
      } finally {
        spy.mockRestore();
        expect(refused).toBe(1);
      }
    }

    it.each(['posted', 'settled'] as const)('at the post: the other run has %s', async (stage) => {
      const [a, b] = [await next(), await next()];
      await credit(a, 1_000n);
      const [key, body] = [freshKey(), input(a, b, 5_000n)];
      const other = stepped((svc) => runSend(svc, body, key, NOW));
      const r = await refusedThen(body, key, async () => {
        await credit(a, 5_000n);
        await (stage === 'posted' ? other.until('settle') : finish(other));
      });
      expect(r.transfer.state).toBe('settled');
      expect((await finish(other)).transfer).toEqual(r.transfer);
      expect(await statesOf(key)).toEqual(['created', 'submitted', 'settled']);
      expect(await journalsOf(key)).toEqual([settleKey(key)]);
      expect(await available(a.partyId)).toBe(1_000n);
      expect(await available(b.partyId)).toBe(5_000n);
    });

    it.each(['posted the hold', 'held'] as const)('at the hold: the other run has %s, and the hold stays in place', async (stage) => {
      const [a, b] = [await next(), await next()];
      await credit(a, 1_000n);
      const [key, body] = [freshKey(), input(a, b, 60_000n)];
      const r = await refusedThen(body, key, async () => {
        await credit(a, 60_000n);
        if (stage === 'held') return runSend(p2p(), body, key, NOW);
        // The journal alone, as a run that has not moved the transfer yet leaves it.
        const wallet = await app.services.accounts.memberAccount(a.partyId, 'wallet', 'ILS');
        const pending = await app.services.accounts.memberAccount(a.partyId, 'pending', 'ILS');
        return app.services.ledger.postNoOverdraft({ idempotencyKey: holdKey(key), kind: 'p2p_hold', transferId: (await byKey(key)).id, effectiveAt: NOW, postings: [{ accountId: wallet, currency: 'ILS', amountMinor: 60_000n }, { accountId: pending, currency: 'ILS', amountMinor: -60_000n }] });
      });
      expect(r.transfer.state).toBe('pending_hold');
      expect(await statesOf(key)).toEqual(['created', 'submitted', 'pending_hold']);
      expect(await journalsOf(key)).toEqual([holdKey(key)]);
      expect(await purseOf(a)).toEqual({ available: 1_000n, holds: 60_000n });
    });
  });

  describe('a transfer that ended answers as its replay', () => {
    const settleIt = (body: ReturnType<typeof input>, key: string) => runSend(p2p(), body, key, NOW);
    it.each([
      ['failed', 'submit', 1_000n, (_b: unknown, _k: string, id: string) => app.services.transfers.apply(id, 'fail', NOW, { failureCode: 'RESTART_REQUIRED' })],
      ['cancelled', 'submit', 60_000n, async (b: ReturnType<typeof input>, k: string, id: string) => (await settleIt(b, k), p2p().cancel(b.fromPartyId, id, NOW))],
      ['cancelled', 'hold', 60_000n, async (b: ReturnType<typeof input>, k: string, id: string) => (await settleIt(b, k), p2p().cancel(b.fromPartyId, id, NOW))],
      ['failed', 'post', 1_000n, (_b: unknown, _k: string, id: string) => app.services.transfers.apply(id, 'fail', NOW, { failureCode: 'LIMIT_EXCEEDED' })],
      ['reversed', 'settle', 1_000n, async (b: ReturnType<typeof input>, k: string, id: string) => (await settleIt(b, k), app.services.transfers.apply(id, 'reverse', NOW))],
    ] as const)('%s, met at %s', async (state, step, minor, end) => {
      const [a, b] = [await next(), await next()];
      await credit(a, 100_000n);
      const [key, body] = [freshKey(), input(a, b, minor)];
      const sent = { toPartyId: b.partyId, amount: ils(minor.toString()) };
      const late = stepped((svc) => svc.send(a.partyId, sent, key, NOW));
      await late.until(step);
      await end(body, key, (await byKey(key)).id);
      const journals = await journalsOf(key);
      const answer = await finish(late);
      expect(answer.state).toBe(state);
      expect(answer).toEqual(await p2p().send(a.partyId, sent, key, NOW));
      expect((await byKey(key)).state).toBe(state);
      expect(await journalsOf(key)).toEqual(journals);
    });

    it('two runs refused for the same reason both answer that reason', async () => {
      const [a, b] = [await next(), await next()];
      await credit(a, 1_000n);
      const [key, body] = [freshKey(), input(a, b, 5_000n)];
      const late = stepped((svc) => runSend(svc, body, key, NOW));
      await late.until('post');
      await expect(runSend(p2p(), body, key, NOW)).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
      await expect(finish(late)).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
      expect(await byKey(key)).toMatchObject({ state: 'failed', failureCode: 'INSUFFICIENT_FUNDS' });
      expect(await journalsOf(key)).toEqual([]);
    });
  });

  describe('the checks before a send never judge it against its own money', () => {
    const judged = (from: Member, to: Member, minor: bigint, key: string): Stepped<Answer> => stepped((svc) => svc.send(from.partyId, { toPartyId: to.partyId, amount: ils(minor.toString()) }, key, NOW), ['eligible']);

    it.each([
      ['the whole balance', 40_000n, 40_000n],
      ['most of the month\'s limit', 50_001n, 200_000n],
    ] as const)('a send of %s made by the other run meanwhile is the answer', async (_what, minor, funds) => {
      const [a, b] = [await next(), await next()];
      await credit(a, funds);
      const key = freshKey();
      const late = judged(a, b, minor, key);
      await late.until('eligible');
      const first = await p2p().send(a.partyId, { toPartyId: b.partyId, amount: ils(minor.toString()) }, key, NOW);
      expect(await finish(late)).toEqual(first);
      expect(await journalsOf(key)).toHaveLength(1);
    });

    it('a transfer another member made under the key changes nothing: the refusal stands', async () => {
      const [a, b, c] = [await next(), await next(), await next()];
      await credit(c, 5_000n);
      const key = freshKey();
      const late = judged(a, b, 1_000n, key);
      await late.until('eligible');
      await p2p().send(c.partyId, { toPartyId: b.partyId, amount: ils('1000') }, key, NOW);
      await expect(finish(late)).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
    });

    it('a transfer the other run made and that failed for the same reason keeps the refusal', async () => {
      const [a, b] = [await next(), await next()];
      const key = freshKey();
      const late = judged(a, b, 1_000n, key);
      await late.until('eligible');
      await expect(runSend(p2p(), input(a, b, 1_000n), key, NOW)).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
      await expect(finish(late)).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
    });

    it('a send that cannot be priced answers the transfer the other run made and priced', async () => {
      const [a, b] = [await next(), await next()];
      await credit(a, 5_000n);
      const key = freshKey();
      let first: SendRun | undefined;
      const spy = vi.spyOn(p2p(), 'price').mockImplementationOnce(async () => {
        first = await runSend(p2p(), input(a, b, 1_000n), key, NOW);
        throw new DomainError('PROVIDER_UNAVAILABLE', 'no valid rate');
      });
      try {
        expect((await runSend(p2p(), input(a, b, 1_000n), key, NOW)).transfer).toEqual(first!.transfer);
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('a hold whose time has passed', () => {
    const LATER = new Date(NOW.getTime() + HOLD_MS);
    async function held() {
      const [a, b] = [await next(), await next()];
      await credit(a, 60_000n);
      const [key, body] = [freshKey(), input(a, b, 60_000n)];
      const run = await runSend(p2p(), body, key, NOW);
      return { a, b, key, body, id: run.transfer.id };
    }

    it.each(['release_hold', 'settle'] as const)('two releases at once, the other done before this one\'s %s: paid once, told once, one answer', async (at) => {
      const { a, b, key, body } = await held();
      const { transfers } = app.services;
      const apply = transfers.apply.bind(transfers);
      const texts = port();
      let other: SendRun | undefined;
      const spy = vi.spyOn(transfers, 'apply').mockImplementation(async (id, event, ...rest) => {
        if (event === at && !spy.mock.calls.slice(0, -1).some(([, e]) => e === at)) other = await runSend(p2p(), body, key, LATER);
        return apply(id, event, ...rest);
      });
      try {
        const r = await runSend(p2p(), body, key, LATER);
        expect(r.transfer).toEqual(other!.transfer);
        expect(r.transfer.state).toBe('settled');
        expect(await texts.told(key)).toBe(1);
      } finally {
        spy.mockRestore();
        texts.restore();
      }
      expect(await journalsOf(key)).toEqual([holdKey(key), releaseKey(key)]);
      expect(await purseOf(a)).toEqual({ available: 0n, holds: 0n });
      expect(await available(b.partyId)).toBe(60_000n);
    });

    it('a release that meets a cancel is still refused, and pays nobody', async () => {
      const { a, b, key, body, id } = await held();
      const release = p2p().release.bind(p2p());
      const spy = vi.spyOn(p2p(), 'release').mockImplementationOnce(async (...args) => {
        await p2p().cancel(a.partyId, id, NOW);
        return release(...args);
      });
      await expect(runSend(p2p(), body, key, LATER)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      spy.mockRestore();
      expect((await byKey(key)).state).toBe('cancelled');
      expect(await available(b.partyId)).toBe(0n);
      expect(await purseOf(a)).toEqual({ available: 60_000n, holds: 0n });
    });
  });

  it('a run refused at every step ends with the refusal: no state is worked on without end', async () => {
    const refusal = new DomainError('IDEMPOTENCY_CONFLICT', 'refused');
    const no = vi.fn(async () => Promise.reject(no.mock.calls.length > 50 ? new Error('still running') : refusal));
    const states = ['created', 'submitted', 'pending'] as const;
    let reads = 0;
    const t = { id: uuidv7(NOW), amount: money(1n, 'ILS') } as unknown as Transfer;
    const fake: SendActivities = { begin: async () => ({ ...t, state: states[reads++ % 3]! }), submit: no, post: no, settle: no, hold: no, release: no, notify: async () => true, shouldHold: async () => false };
    await expect(runSend(fake, { fromPartyId: 'a', toPartyId: 'b', amount: t.amount }, 'bounded-key', NOW)).rejects.toBe(refusal);
    expect(no.mock.calls.length).toBeLessThanOrEqual(5);
  });

  it('an error that is not a refusal is passed on at once', async () => {
    const [a, b] = [await next(), await next()];
    await credit(a, 5_000n);
    const key = freshKey();
    const spy = vi.spyOn(p2p(), 'post').mockRejectedValue(new Error('db down'));
    await expect(runSend(p2p(), input(a, b, 1_000n), key, NOW)).rejects.toThrow('db down');
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
    expect((await byKey(key)).state).toBe('submitted');
  });
});

describe('a converted held send ends once: released or cancelled (T-1994, REQ-PAY-003, REQ-LED-001)', () => {
  const HELD = 20_000n;
  const AT = new Date(NOW.getTime() + 5 * 60_000);
  const LATER = new Date(AT.getTime() + HOLD_MS);
  const CONFLICT = { code: 'IDEMPOTENCY_CONFLICT' };
  const returnKey = (key: string) => `${holdKey(key)}:reversal`;
  let seq = 0;
  const p2p = () => app.services.p2p;
  const count = async (key: string) => (await db.query(`select 1 from ledger.journal where idempotency_key = $1`, [key])).rows.length;
  const journalId = async (key: string) => (await db.query<{ id: string }>('select id from ledger.journal where idempotency_key = $1', [key])).rows[0]?.id;
  async function held() {
    const [a, b] = [await register(`+97250198${String(1000 + seq++)}`), await register(`+97250198${String(1000 + seq++)}`)];
    await fund(a, HELD, 'USD');
    await app.services.preferences.set(b.partyId, { receiveCurrency: 'ILS' }, NOW);
    const key = `one-end-xccy-${seq}`;
    const body = { toPartyId: b.partyId, amount: usd(HELD.toString()) };
    const view = await p2p().send(a.partyId, body, key, AT);
    expect(view.state).toBe('pending_hold');
    return { a, b, key, id: view.id, received: BigInt(view.received!.minor), resume: () => p2p().send(a.partyId, body, key, LATER) };
  }
  type Held = Awaited<ReturnType<typeof held>>;
  const purses = async (h: Held) => {
    const p = (await app.services.accounts.purses(h.a.partyId)).find((x) => x.currency === 'USD')!;
    return { available: p.available.minor, holds: p.holds.minor, received: await available(h.b.partyId, 'ILS') };
  };
  const told = (h: Held) => notifySim().sent.filter((x) => x.data['transferId'] === h.id).length;
  async function expectReleased(h: Held) {
    expect(await app.services.transfers.get(h.id)).toMatchObject({ state: 'settled', journalId: await journalId(releaseKey(h.key)) });
    expect([await count(releaseKey(h.key)), await count(returnKey(h.key))]).toEqual([1, 0]);
    expect(await purses(h)).toEqual({ available: 0n, holds: 0n, received: h.received });
    expect(told(h)).toBe(1);
  }
  async function expectCancelled(h: Held) {
    expect(await app.services.transfers.get(h.id)).toMatchObject({ state: 'cancelled', journalId: await journalId(holdKey(h.key)), reversalJournalId: await journalId(returnKey(h.key)) });
    expect([await count(releaseKey(h.key)), await count(returnKey(h.key))]).toEqual([0, 1]);
    expect(await purses(h)).toEqual({ available: HELD, holds: 0n, received: 0n });
    expect(told(h)).toBe(0);
  }
  const stopsBefore = async (event: string, call: () => Promise<unknown>) => {
    const { transfers } = app.services;
    const real = transfers.apply.bind(transfers);
    const spy = vi.spyOn(transfers, 'apply').mockImplementation(async (id, e, at, extra) => {
      if (e === event) throw new Error('stopped');
      return real(id, e, at, extra);
    });
    await expect(call()).rejects.toThrow('stopped');
    spy.mockRestore();
  };
  beforeAll(async () => { await app.services.rates.publishFromPort('USD/ILS', 3_750_000n, AT); });
  afterEach(() => vi.restoreAllMocks());

  it('a release that stopped after its journal is finished by the next release; a cancel in between is refused and moves nothing', async () => {
    const h = await held();
    await stopsBefore('release_hold', h.resume);
    for (let i = 0; i < 2; i += 1) await expect(p2p().cancel(h.a.partyId, h.id, LATER)).rejects.toMatchObject(CONFLICT);
    for (let i = 0; i < 2; i += 1) expect(await h.resume()).toMatchObject({ id: h.id, state: 'settled' });
    await expectReleased(h);
  });

  it('a cancel that stopped after its journal is recorded by the release run or by the next cancel, with the plan usage given back once', async () => {
    for (const next of ['release', 'cancel'] as const) {
      const h = await held();
      const back = vi.spyOn(app.services.p2pLimits, 'giveBack');
      await stopsBefore('cancel', () => p2p().cancel(h.a.partyId, h.id, AT));
      expect(back).not.toHaveBeenCalled();
      const go = () => (next === 'release' ? h.resume() : p2p().cancel(h.a.partyId, h.id, AT));
      expect(await go()).toMatchObject({ id: h.id, state: 'cancelled' });
      expect(back.mock.calls).toEqual([[usageKey(h.key)]]);
      expect(await go()).toMatchObject({ id: h.id, state: 'cancelled' });
      await expectCancelled(h);
      vi.restoreAllMocks();
    }
  });

  it('a release about to post when the sender cancels is refused and pays nobody', async () => {
    const h = await held();
    const { ledger } = app.services;
    const real = ledger.post.bind(ledger);
    vi.spyOn(ledger, 'post').mockImplementation(async (input, guard) => {
      if (input.idempotencyKey === releaseKey(h.key)) await p2p().cancel(h.a.partyId, h.id, LATER);
      return real(input, guard);
    });
    await expect(h.resume()).rejects.toMatchObject({ ...CONFLICT, message: 'The hold was already returned to the sender' });
    vi.restoreAllMocks();
    await expectCancelled(h);
  });
});
